package main

import (
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// runWgetShim implements a fallback `wget` compatible with Antigravity Remote-SSH:
//
//	wget --tries=3 --timeout=10 --continue --quiet -O $temp_file "$url"
//
// Respects HTTP_PROXY / HTTPS_PROXY / NO_PROXY automatically.
func runWgetShim(args []string) int {
	var (
		outFile    string
		quiet      bool
		cont       bool
		spider     bool
		insecure   bool
		tries      = 3
		timeoutSec = 30
		userAgent  = "Wget/1.21.4 (agy-ctr-agent)"
		headers    []string
		urls       []string
	)

	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-O" || a == "--output-document":
			if i+1 < len(args) {
				i++
				outFile = args[i]
			}
		case strings.HasPrefix(a, "--output-document="):
			outFile = strings.TrimPrefix(a, "--output-document=")
		case strings.HasPrefix(a, "-O") && len(a) > 2:
			outFile = a[2:]
		case a == "-q" || a == "--quiet" || a == "-nv" || a == "--no-verbose":
			quiet = true
		case a == "-c" || a == "--continue":
			cont = true
		case a == "--spider":
			spider = true
		case a == "--no-check-certificate":
			insecure = true
		case a == "-t" || a == "--tries":
			if i+1 < len(args) {
				i++
				if v, err := strconv.Atoi(args[i]); err == nil && v >= 0 {
					tries = v
				}
			}
		case strings.HasPrefix(a, "--tries="):
			if v, err := strconv.Atoi(strings.TrimPrefix(a, "--tries=")); err == nil && v >= 0 {
				tries = v
			}
		case a == "-T" || a == "--timeout" || a == "--connect-timeout" || a == "--read-timeout":
			if i+1 < len(args) {
				i++
				if v, err := strconv.ParseFloat(args[i], 64); err == nil && v > 0 {
					timeoutSec = int(v)
					if timeoutSec < 1 {
						timeoutSec = 1
					}
				}
			}
		case strings.HasPrefix(a, "--timeout="):
			if v, err := strconv.ParseFloat(strings.TrimPrefix(a, "--timeout="), 64); err == nil && v > 0 {
				timeoutSec = int(v)
				if timeoutSec < 1 {
					timeoutSec = 1
				}
			}
		case a == "-U" || a == "--user-agent":
			if i+1 < len(args) {
				i++
				userAgent = args[i]
			}
		case strings.HasPrefix(a, "--user-agent="):
			userAgent = strings.TrimPrefix(a, "--user-agent=")
		case a == "--header":
			if i+1 < len(args) {
				i++
				headers = append(headers, args[i])
			}
		case strings.HasPrefix(a, "--header="):
			headers = append(headers, strings.TrimPrefix(a, "--header="))
		case a == "--version" || a == "-V":
			fmt.Println("GNU Wget 1.21.4 (agy-ctr-agent shim)")
			return 0
		case strings.HasPrefix(a, "-"):
			// Ignore other presentation/logging flags gracefully
		default:
			urls = append(urls, a)
		}
	}

	if len(urls) == 0 {
		if !quiet {
			fmt.Fprintln(os.Stderr, "wget (agy-ctr-agent): missing URL")
		}
		return 1
	}
	if tries == 0 {
		tries = 10
	}

	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ResponseHeaderTimeout: time.Duration(timeoutSec) * time.Second,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   time.Duration(timeoutSec) * time.Second,
	}
	if insecure {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	client := &http.Client{
		Transport: tr,
	}

	targetURL := urls[0]
	if outFile == "" && !spider {
		base := filepath.Base(strings.Split(targetURL, "?")[0])
		if base == "" || base == "/" || base == "." {
			base = "index.html"
		}
		outFile = base
	}

	var lastErr error
	for attempt := 1; attempt <= tries; attempt++ {
		err := downloadOnce(client, targetURL, outFile, cont, spider, userAgent, headers)
		if err == nil {
			return 0
		}
		lastErr = err
		if attempt < tries {
			time.Sleep(time.Duration(attempt) * 500 * time.Millisecond)
		}
	}

	if !quiet && lastErr != nil {
		fmt.Fprintf(os.Stderr, "wget (agy-ctr-agent): %v\n", lastErr)
	}
	return 4
}

func downloadOnce(client *http.Client, urlStr, outFile string, cont, spider bool, ua string, headers []string) error {
	method := http.MethodGet
	if spider {
		method = http.MethodHead
	}
	req, err := http.NewRequest(method, urlStr, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", ua)
	for _, h := range headers {
		if idx := strings.IndexByte(h, ':'); idx > 0 {
			req.Header.Add(strings.TrimSpace(h[:idx]), strings.TrimSpace(h[idx+1:]))
		}
	}

	var existingSize int64
	if cont && !spider && outFile != "-" && outFile != "" {
		if st, err := os.Stat(outFile); err == nil && st.Size() > 0 {
			existingSize = st.Size()
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", existingSize))
		}
	}

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if spider {
		if resp.StatusCode >= 200 && resp.StatusCode < 400 {
			return nil
		}
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	// 416 Requested Range Not Satisfiable when file is already completely downloaded
	if cont && existingSize > 0 && resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		return nil
	}

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, resp.Status)
	}

	if outFile == "-" {
		_, err = io.Copy(os.Stdout, resp.Body)
		return err
	}

	if dir := filepath.Dir(outFile); dir != "" && dir != "." {
		_ = os.MkdirAll(dir, 0755)
	}

	flags := os.O_CREATE | os.O_WRONLY
	if cont && existingSize > 0 && resp.StatusCode == http.StatusPartialContent {
		flags |= os.O_APPEND
	} else {
		flags |= os.O_TRUNC
	}

	f, err := os.OpenFile(outFile, flags, 0644)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(f, resp.Body)
	closeErr := f.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

// runPsShim implements a lightweight `/proc`-backed `ps` fallback so slim containers
// without `procps` satisfy Antigravity's keepalive check: `ps -p $SERVER_PID`.
func runPsShim(args []string) int {
	var pids []int
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "-p" || a == "--pid" {
			if i+1 < len(args) {
				i++
				pids = append(pids, parsePIDList(args[i])...)
			}
		} else if strings.HasPrefix(a, "-p") && len(a) > 2 {
			pids = append(pids, parsePIDList(a[2:])...)
		} else if strings.HasPrefix(a, "--pid=") {
			pids = append(pids, parsePIDList(strings.TrimPrefix(a, "--pid="))...)
		}
	}

	fmt.Println("  PID TTY          TIME CMD")
	if len(pids) > 0 {
		found := 0
		for _, pid := range pids {
			if ok, cmd := processAlive(pid); ok {
				fmt.Printf("%5d ?        00:00:00 %s\n", pid, cmd)
				found++
			}
		}
		if found > 0 {
			return 0
		}
		return 1
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		fmt.Printf("%5d ?        00:00:00 agy-ctr-agent\n", os.Getpid())
		return 0
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(ent.Name())
		if err != nil || pid <= 0 {
			continue
		}
		if ok, cmd := processAlive(pid); ok {
			fmt.Printf("%5d ?        00:00:00 %s\n", pid, cmd)
		}
	}
	return 0
}

func parsePIDList(s string) []int {
	var out []int
	for _, part := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' }) {
		if pid, err := strconv.Atoi(strings.TrimSpace(part)); err == nil && pid > 0 {
			out = append(out, pid)
		}
	}
	return out
}

func processAlive(pid int) (bool, string) {
	if pid <= 0 {
		return false, ""
	}
	statPath := fmt.Sprintf("/proc/%d/stat", pid)
	if data, err := os.ReadFile(statPath); err == nil {
		s := string(data)
		// Format: pid (comm) state ...
		l := strings.IndexByte(s, '(')
		r := strings.LastIndexByte(s, ')')
		if l >= 0 && r > l {
			comm := s[l+1 : r]
			rest := strings.TrimSpace(s[r+1:])
			if len(rest) > 0 && (rest[0] == 'Z' || rest[0] == 'X') {
				return false, ""
			}
			if cmdline, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid)); err == nil && len(cmdline) > 0 {
				cleaned := strings.TrimSpace(strings.ReplaceAll(string(cmdline), "\x00", " "))
				if cleaned != "" {
					return true, cleaned
				}
			}
			return true, comm
		}
	}
	// Fallback when /proc is not mounted (e.g. macOS local testing)
	if _, err := os.Stat("/proc"); os.IsNotExist(err) {
		err := syscall.Kill(pid, 0)
		if err == nil || err == syscall.EPERM {
			return true, "process"
		}
	}
	return false, ""
}

// runPgrepShim implements `pgrep [-f] <pattern>` backed by `/proc`.
func runPgrepShim(args []string) int {
	fullCmd := false
	exact := false
	var patterns []string

	for i := 0; i < len(args); i++ {
		a := args[i]
		switch a {
		case "-f":
			fullCmd = true
		case "-x":
			exact = true
		case "-u", "-U", "-P", "-g":
			if i+1 < len(args) {
				i++
			}
		default:
			if !strings.HasPrefix(a, "-") {
				patterns = append(patterns, a)
			}
		}
	}
	if len(patterns) == 0 {
		return 2
	}
	pat := patterns[0]
	if exact {
		pat = "^" + pat + "$"
	}
	re, err := regexp.Compile(pat)
	if err != nil {
		re = regexp.MustCompile(regexp.QuoteMeta(patterns[0]))
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 1
	}

	selfPID := os.Getpid()
	ppid := os.Getppid()
	matched := 0
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(ent.Name())
		if err != nil || pid <= 0 || pid == selfPID || pid == ppid {
			continue
		}
		ok, cmd := processAlive(pid)
		if !ok {
			continue
		}
		target := cmd
		if !fullCmd {
			if commBytes, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
				target = strings.TrimSpace(string(commBytes))
			}
		}
		if re.MatchString(target) {
			fmt.Println(pid)
			matched++
		}
	}
	if matched > 0 {
		return 0
	}
	return 1
}
