package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

type stdioConn struct {
	r         *os.File
	w         *os.File
	closeOnce sync.Once
}

func newStdioConn(r, w *os.File) net.Conn {
	return &stdioConn{r: r, w: w}
}

func (c *stdioConn) Read(b []byte) (int, error)  { return c.r.Read(b) }
func (c *stdioConn) Write(b []byte) (int, error) { return c.w.Write(b) }
func (c *stdioConn) Close() error {
	var err error
	c.closeOnce.Do(func() {
		_ = c.r.Close()
		err = c.w.Close()
	})
	return err
}
func (c *stdioConn) LocalAddr() net.Addr                { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 22} }
func (c *stdioConn) RemoteAddr() net.Addr               { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0} }
func (c *stdioConn) SetDeadline(t time.Time) error      { return nil }
func (c *stdioConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *stdioConn) SetWriteDeadline(t time.Time) error { return nil }

type SSHServer struct {
	rtEnv  *RuntimeEnv
	logger *log.Logger
	signer ssh.Signer
}

func loadOrCreateHostSigner(dataDir string) (ssh.Signer, error) {
	keyPath := filepath.Join(dataDir, "ssh_host_ed25519_key")
	if raw, err := os.ReadFile(keyPath); err == nil && len(raw) > 0 {
		if signer, err := ssh.ParsePrivateKey(raw); err == nil {
			return signer, nil
		}
	}

	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	block, err := ssh.MarshalPrivateKey(priv, "agy-ctr-agent-hostkey")
	if err != nil {
		return nil, err
	}
	pemBytes := pem.EncodeToMemory(block)
	if err := os.WriteFile(keyPath, pemBytes, 0600); err != nil {
		return nil, err
	}
	return ssh.NewSignerFromKey(priv)
}

func newSSHServer(rtEnv *RuntimeEnv, logger *log.Logger) (*SSHServer, error) {
	signer, err := loadOrCreateHostSigner(rtEnv.DataDir)
	if err != nil {
		return nil, err
	}
	return &SSHServer{
		rtEnv:  rtEnv,
		logger: logger,
		signer: signer,
	}, nil
}

func (s *SSHServer) checkAuthorizedKey(candidate ssh.PublicKey) bool {
	authPath := filepath.Join(s.rtEnv.DataDir, "authorized_keys")
	raw, err := os.ReadFile(authPath)
	if err != nil {
		s.logger.Printf("failed to read %s: %v", authPath, err)
		return false
	}
	candBytes := candidate.Marshal()
	rest := raw
	for len(rest) > 0 {
		pub, _, _, next, err := ssh.ParseAuthorizedKey(rest)
		if err != nil {
			// Skip malformed or comment line cleanly
			idx := bytes.IndexByte(rest, '\n')
			if idx < 0 {
				break
			}
			rest = rest[idx+1:]
			continue
		}
		if bytes.Equal(pub.Marshal(), candBytes) {
			return true
		}
		rest = next
	}
	return false
}

func (s *SSHServer) ServeConn(nc net.Conn) error {
	cfg := &ssh.ServerConfig{
		PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if s.checkAuthorizedKey(key) {
				return &ssh.Permissions{}, nil
			}
			return nil, fmt.Errorf("public key rejected for %s", conn.User())
		},
	}
	cfg.AddHostKey(s.signer)

	sshConn, chans, reqs, err := ssh.NewServerConn(nc, cfg)
	if err != nil {
		return err
	}
	defer sshConn.Close()

	var (
		fwdMu     sync.Mutex
		listeners = make(map[string]net.Listener)
	)
	defer func() {
		fwdMu.Lock()
		for _, ln := range listeners {
			_ = ln.Close()
		}
		fwdMu.Unlock()
	}()

	go s.handleGlobalRequests(sshConn, reqs, &fwdMu, listeners)

	var chanWg sync.WaitGroup
	for newChan := range chans {
		switch newChan.ChannelType() {
		case "session":
			chanWg.Add(1)
			go func(nc ssh.NewChannel) {
				defer chanWg.Done()
				s.handleSessionChannel(sshConn, nc)
			}(newChan)
		case "direct-tcpip":
			chanWg.Add(1)
			go func(nc ssh.NewChannel) {
				defer chanWg.Done()
				s.handleDirectTCPIP(nc)
			}(newChan)
		default:
			_ = newChan.Reject(ssh.UnknownChannelType, "unsupported channel type")
		}
	}

	chanWg.Wait()
	return nil
}

type tcpipForwardReq struct {
	BindAddr string
	BindPort uint32
}

type tcpipForwardResp struct {
	BoundPort uint32
}

type forwardedTCPIPPayload struct {
	Addr       string
	Port       uint32
	OriginAddr string
	OriginPort uint32
}

func (s *SSHServer) handleGlobalRequests(
	sshConn *ssh.ServerConn,
	reqs <-chan *ssh.Request,
	fwdMu *sync.Mutex,
	listeners map[string]net.Listener,
) {
	for req := range reqs {
		switch req.Type {
		case "keepalive@openssh.com", "no-more-sessions@openssh.com":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "tcpip-forward":
			var p tcpipForwardReq
			if err := ssh.Unmarshal(req.Payload, &p); err != nil {
				if req.WantReply {
					_ = req.Reply(false, nil)
				}
				continue
			}
			bindHost := p.BindAddr
			if bindHost == "" || bindHost == "localhost" {
				bindHost = "127.0.0.1"
			}
			ln, err := net.Listen("tcp", net.JoinHostPort(bindHost, strconv.Itoa(int(p.BindPort))))
			if err != nil {
				s.logger.Printf("tcpip-forward listen failed on %s:%d: %v", bindHost, p.BindPort, err)
				if req.WantReply {
					_ = req.Reply(false, nil)
				}
				continue
			}
			actualPort := uint32(ln.Addr().(*net.TCPAddr).Port)
			key := fmt.Sprintf("%s:%d", p.BindAddr, actualPort)
			fwdMu.Lock()
			listeners[key] = ln
			fwdMu.Unlock()

			if req.WantReply {
				if p.BindPort == 0 {
					_ = req.Reply(true, ssh.Marshal(&tcpipForwardResp{BoundPort: actualPort}))
				} else {
					_ = req.Reply(true, nil)
				}
			}

			go func(l net.Listener, reportedAddr string, reportedPort uint32) {
				for {
					tc, err := l.Accept()
					if err != nil {
						return
					}
					go func(c net.Conn) {
						origHost, origPortStr, _ := net.SplitHostPort(c.RemoteAddr().String())
						origPort, _ := strconv.Atoi(origPortStr)
						payload := ssh.Marshal(&forwardedTCPIPPayload{
							Addr:       reportedAddr,
							Port:       reportedPort,
							OriginAddr: origHost,
							OriginPort: uint32(origPort),
						})
						ch, chReqs, err := sshConn.OpenChannel("forwarded-tcpip", payload)
						if err != nil {
							_ = c.Close()
							return
						}
						go ssh.DiscardRequests(chReqs)
						pipeBidirectional(ch, c)
					}(tc)
				}
			}(ln, p.BindAddr, actualPort)

		case "cancel-tcpip-forward":
			var p tcpipForwardReq
			if err := ssh.Unmarshal(req.Payload, &p); err == nil {
				key := fmt.Sprintf("%s:%d", p.BindAddr, p.BindPort)
				fwdMu.Lock()
				if ln, ok := listeners[key]; ok {
					_ = ln.Close()
					delete(listeners, key)
				}
				fwdMu.Unlock()
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

type directTCPIPPayload struct {
	DestHost   string
	DestPort   uint32
	OriginHost string
	OriginPort uint32
}

func (s *SSHServer) handleDirectTCPIP(newChan ssh.NewChannel) {
	var p directTCPIPPayload
	if err := ssh.Unmarshal(newChan.ExtraData(), &p); err != nil {
		_ = newChan.Reject(ssh.Prohibited, "invalid direct-tcpip payload")
		return
	}
	target := net.JoinHostPort(p.DestHost, strconv.Itoa(int(p.DestPort)))
	tcpConn, err := net.DialTimeout("tcp", target, 15*time.Second)
	if err != nil {
		s.logger.Printf("direct-tcpip dial %s failed: %v", target, err)
		_ = newChan.Reject(ssh.ConnectionFailed, err.Error())
		return
	}

	ch, reqs, err := newChan.Accept()
	if err != nil {
		_ = tcpConn.Close()
		return
	}
	go ssh.DiscardRequests(reqs)
	pipeBidirectional(ch, tcpConn)
}

func pipeBidirectional(ch ssh.Channel, conn net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		_, _ = io.Copy(conn, ch)
		if cw, ok := conn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()

	go func() {
		defer wg.Done()
		_, _ = io.Copy(ch, conn)
		_ = ch.CloseWrite()
	}()

	wg.Wait()
	_ = conn.Close()
	_ = ch.Close()
}

type envReqPayload struct {
	Name  string
	Value string
}

type ptyReqPayload struct {
	Term   string
	Cols   uint32
	Rows   uint32
	Width  uint32
	Height uint32
	Modes  string
}

type winChangePayload struct {
	Cols   uint32
	Rows   uint32
	Width  uint32
	Height uint32
}

type execReqPayload struct {
	Command string
}

type subsystemReqPayload struct {
	Name string
}

type signalReqPayload struct {
	Signal string
}

type exitStatusPayload struct {
	Status uint32
}

func (s *SSHServer) handleSessionChannel(sshConn *ssh.ServerConn, newChan ssh.NewChannel) {
	ch, reqs, err := newChan.Accept()
	if err != nil {
		return
	}

	extraEnv := make(map[string]string)
	var (
		ptmx    *os.File
		tty     *os.File
		procMu  sync.Mutex
		running *exec.Cmd
	)

	cleanupPTY := func() {
		if tty != nil {
			_ = tty.Close()
			tty = nil
		}
		if ptmx != nil {
			_ = ptmx.Close()
			ptmx = nil
		}
	}

	// Ensure child wrapper process is cleaned up if SSH transport disconnects abruptly.
	connClosed := make(chan struct{})
	go func() {
		_ = sshConn.Wait()
		close(connClosed)
		procMu.Lock()
		if running != nil && running.Process != nil {
			_ = running.Process.Signal(syscall.SIGTERM)
		}
		procMu.Unlock()
	}()

	for req := range reqs {
		switch req.Type {
		case "keepalive@openssh.com":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}

		case "env":
			var p envReqPayload
			if err := ssh.Unmarshal(req.Payload, &p); err == nil && p.Name != "" {
				extraEnv[p.Name] = p.Value
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
			} else if req.WantReply {
				_ = req.Reply(false, nil)
			}

		case "pty-req":
			var p ptyReqPayload
			if err := ssh.Unmarshal(req.Payload, &p); err != nil {
				if req.WantReply {
					_ = req.Reply(false, nil)
				}
				continue
			}
			m, t, err := pty.Open()
			if err != nil {
				s.logger.Printf("pty.Open failed: %v", err)
				if req.WantReply {
					_ = req.Reply(false, nil)
				}
				continue
			}
			ptmx, tty = m, t
			_ = pty.Setsize(ptmx, &pty.Winsize{
				Cols: uint16(p.Cols),
				Rows: uint16(p.Rows),
				X:    uint16(p.Width),
				Y:    uint16(p.Height),
			})
			if p.Term != "" {
				extraEnv["TERM"] = p.Term
			} else {
				extraEnv["TERM"] = "xterm-256color"
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}

		case "window-change":
			var p winChangePayload
			if err := ssh.Unmarshal(req.Payload, &p); err == nil && ptmx != nil {
				_ = pty.Setsize(ptmx, &pty.Winsize{
					Cols: uint16(p.Cols),
					Rows: uint16(p.Rows),
					X:    uint16(p.Width),
					Y:    uint16(p.Height),
				})
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}

		case "signal":
			var p signalReqPayload
			if err := ssh.Unmarshal(req.Payload, &p); err == nil {
				procMu.Lock()
				if running != nil && running.Process != nil {
					_ = running.Process.Signal(parseSSHSignal(p.Signal))
				}
				procMu.Unlock()
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}

		case "subsystem":
			var p subsystemReqPayload
			if err := ssh.Unmarshal(req.Payload, &p); err != nil || p.Name != "sftp" {
				if req.WantReply {
					_ = req.Reply(false, nil)
				}
				continue
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
			go func() {
				defer cleanupPTY()
				defer ch.Close()
				srv, err := sftp.NewServer(ch, sftp.WithServerWorkingDirectory(s.rtEnv.HomeDir))
				if err == nil {
					_ = srv.Serve()
				}
				_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(&exitStatusPayload{Status: 0}))
				_ = ch.CloseWrite()
			}()

		case "shell", "exec":
			var cmdStr string
			if req.Type == "exec" {
				var p execReqPayload
				if err := ssh.Unmarshal(req.Payload, &p); err != nil {
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					continue
				}
				cmdStr = p.Command
			}

			var cmd *exec.Cmd
			if req.Type == "shell" {
				if strings.HasSuffix(s.rtEnv.Shell, "bash") {
					cmd = exec.Command(s.rtEnv.Shell, "-l")
				} else {
					cmd = exec.Command(s.rtEnv.Shell)
				}
			} else {
				cmd = exec.Command(s.rtEnv.Shell, "-c", cmdStr)
			}

			cmd.Env = s.rtEnv.BuildSessionEnv(extraEnv)
			if st, err := os.Stat(s.rtEnv.HomeDir); err == nil && st.IsDir() {
				cmd.Dir = s.rtEnv.HomeDir
			} else {
				cmd.Dir = "/"
			}

			if ptmx != nil && tty != nil {
				cmd.Stdin = tty
				cmd.Stdout = tty
				cmd.Stderr = tty
				cmd.SysProcAttr = &syscall.SysProcAttr{
					Setsid:  true,
					Setctty: true,
				}
				if err := cmd.Start(); err != nil {
					s.logger.Printf("failed to start PTY command: %v", err)
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					cleanupPTY()
					_ = ch.Close()
					return
				}
				procMu.Lock()
				running = cmd
				procMu.Unlock()

				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				// Close slave tty in parent so ptmx receives EOF when child exits.
				_ = tty.Close()
				tty = nil

				go func(master *os.File) {
					_, _ = io.Copy(master, ch)
				}(ptmx)

				go func(master *os.File) {
					var outWg sync.WaitGroup
					outWg.Add(1)
					go func() {
						defer outWg.Done()
						_, _ = io.Copy(ch, master)
					}()

					waitErr := cmd.Wait()
					_ = master.Close()
					outWg.Wait()

					code := exitCodeFromErr(waitErr)
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(&exitStatusPayload{Status: uint32(code)}))
					_ = ch.CloseWrite()
					_ = ch.Close()
				}(ptmx)
				ptmx = nil

			} else {
				// Non-PTY execution (used by Antigravity IDE: `ssh -v -T ... bash -s`).
				// CRITICAL: Client sends SSH_MSG_CHANNEL_EOF right after piping install script
				// while keeping stdout/stderr open for server port output and keepalive loop!
				stdinPipe, err1 := cmd.StdinPipe()
				stdoutPipe, err2 := cmd.StdoutPipe()
				stderrPipe, err3 := cmd.StderrPipe()
				if err := errors.Join(err1, err2, err3); err != nil {
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					_ = ch.Close()
					return
				}

				if err := cmd.Start(); err != nil {
					s.logger.Printf("failed to start non-PTY command %q: %v", cmdStr, err)
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					_ = ch.Close()
					return
				}
				procMu.Lock()
				running = cmd
				procMu.Unlock()

				if req.WantReply {
					_ = req.Reply(true, nil)
				}

				// Half-close stdin pipe on client EOF; NEVER close `ch` here!
				go func() {
					_, _ = io.Copy(stdinPipe, ch)
					_ = stdinPipe.Close()
				}()

				var outWg sync.WaitGroup
				outWg.Add(2)
				go func() {
					defer outWg.Done()
					_, _ = io.Copy(ch, stdoutPipe)
				}()
				go func() {
					defer outWg.Done()
					_, _ = io.Copy(ch.Stderr(), stderrPipe)
				}()

				go func() {
					outWg.Wait()
					waitErr := cmd.Wait()
					code := exitCodeFromErr(waitErr)
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(&exitStatusPayload{Status: uint32(code)}))
					_ = ch.CloseWrite()
					_ = ch.Close()
				}()
			}

		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

func exitCodeFromErr(err error) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode()
	}
	return 1
}

func parseSSHSignal(sig string) syscall.Signal {
	switch strings.TrimPrefix(strings.ToUpper(sig), "SIG") {
	case "INT":
		return syscall.SIGINT
	case "TERM":
		return syscall.SIGTERM
	case "KILL":
		return syscall.SIGKILL
	case "HUP":
		return syscall.SIGHUP
	case "QUIT":
		return syscall.SIGQUIT
	case "USR1":
		return syscall.SIGUSR1
	case "USR2":
		return syscall.SIGUSR2
	default:
		return syscall.SIGTERM
	}
}
