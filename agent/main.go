package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
)

const AgentVersion = "0.1.0"

type InspectInfo struct {
	Version string `json:"version"`
	OS      string `json:"os"`
	Arch    string `json:"arch"`
	UID     int    `json:"uid"`
	User    string `json:"user"`
	Home    string `json:"home"`
	Shell   string `json:"shell"`
	Workdir string `json:"workdir"`
	DataDir string `json:"dataDir"`
}

func main() {
	exeBase := filepath.Base(os.Args[0])
	switch exeBase {
	case "wget":
		os.Exit(runWgetShim(os.Args[1:]))
	case "ps":
		os.Exit(runPsShim(os.Args[1:]))
	case "pgrep":
		os.Exit(runPgrepShim(os.Args[1:]))
	}

	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "__wget":
			os.Exit(runWgetShim(os.Args[2:]))
		case "__ps":
			os.Exit(runPsShim(os.Args[2:]))
		case "__pgrep":
			os.Exit(runPgrepShim(os.Args[2:]))
		}
	}

	var (
		stdioMode   bool
		listenAddr  string
		customDir   string
		showVersion bool
		inspectMode bool
		setupShims  bool
		debugLog    bool
	)

	flag.BoolVar(&stdioMode, "stdio", false, "Run SSH server over stdin/stdout")
	flag.StringVar(&listenAddr, "listen", "", "Run SSH server listening on TCP address (for testing)")
	flag.StringVar(&customDir, "dir", "", "Override state directory (default ~/.antigravity-ctr)")
	flag.BoolVar(&showVersion, "version", false, "Print version and exit")
	flag.BoolVar(&inspectMode, "inspect", false, "Print container runtime info as JSON and exit")
	flag.BoolVar(&setupShims, "setup", false, "Initialize state dir, host key, and fallback shims")
	flag.BoolVar(&debugLog, "debug", false, "Enable debug logging to agent.log")
	flag.Parse()

	if showVersion {
		fmt.Printf("agy-ctr-agent %s (%s/%s)\n", AgentVersion, runtime.GOOS, runtime.GOARCH)
		return
	}

	rtEnv, err := resolveRuntimeEnv(customDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "agy-ctr-agent: failed to initialize runtime env: %v\n", err)
		os.Exit(1)
	}

	// Never log to stdout; stdout is reserved for SSH protocol in --stdio mode.
	logger := setupLogger(rtEnv.DataDir, debugLog)

	if inspectMode {
		_, _ = loadOrCreateHostSigner(rtEnv.DataDir)
		info := InspectInfo{
			Version: AgentVersion,
			OS:      runtime.GOOS,
			Arch:    runtime.GOARCH,
			UID:     rtEnv.UID,
			User:    rtEnv.Username,
			Home:    rtEnv.HomeDir,
			Shell:   rtEnv.Shell,
			Workdir: rtEnv.Workdir,
			DataDir: rtEnv.DataDir,
		}
		enc := json.NewEncoder(os.Stdout)
		_ = enc.Encode(info)
		return
	}

	if setupShims {
		if _, err := loadOrCreateHostSigner(rtEnv.DataDir); err != nil {
			fmt.Fprintf(os.Stderr, "agy-ctr-agent: failed to initialize host key: %v\n", err)
			os.Exit(1)
		}
		fmt.Println(rtEnv.DataDir)
		return
	}

	srv, err := newSSHServer(rtEnv, logger)
	if err != nil {
		fmt.Fprintf(os.Stderr, "agy-ctr-agent: failed to create SSH server: %v\n", err)
		os.Exit(1)
	}

	if stdioMode {
		conn := newStdioConn(os.Stdin, os.Stdout)
		if err := srv.ServeConn(conn); err != nil && err != io.EOF {
			logger.Printf("stdio session ended: %v", err)
		}
		return
	}

	if listenAddr != "" {
		ln, err := net.Listen("tcp", listenAddr)
		if err != nil {
			fmt.Fprintf(os.Stderr, "agy-ctr-agent: listen error: %v\n", err)
			os.Exit(1)
		}
		defer ln.Close()
		fmt.Fprintf(os.Stderr, "LISTENING %s\n", ln.Addr().String())
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(nc net.Conn) {
				if err := srv.ServeConn(nc); err != nil && err != io.EOF {
					logger.Printf("conn ended: %v", err)
				}
			}(c)
		}
	}

	flag.Usage()
	os.Exit(2)
}

func setupLogger(dataDir string, enableFile bool) *log.Logger {
	if !enableFile {
		return log.New(io.Discard, "", 0)
	}
	logPath := filepath.Join(dataDir, "agent.log")
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return log.New(io.Discard, "", 0)
	}
	return log.New(f, "[agy-ctr-agent] ", log.LstdFlags|log.Lmicroseconds)
}
