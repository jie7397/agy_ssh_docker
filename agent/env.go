package main

import (
	"bufio"
	"bytes"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
)

type RuntimeEnv struct {
	UID      int
	Username string
	HomeDir  string
	Shell    string
	Workdir  string
	DataDir  string
	ShimDir  string
}

func resolveRuntimeEnv(customDir string) (*RuntimeEnv, error) {
	uid := os.Getuid()
	username, homeDir, shell := lookupPasswd(uid)

	if username == "" {
		if u, err := user.Current(); err == nil {
			if u.Username != "" {
				username = u.Username
			}
			if homeDir == "" && u.HomeDir != "" {
				homeDir = u.HomeDir
			}
		}
	}
	if username == "" {
		if envUser := os.Getenv("USER"); envUser != "" {
			username = envUser
		} else if uid == 0 {
			username = "root"
		} else {
			username = fmt.Sprintf("uid%d", uid)
		}
	}
	if homeDir == "" {
		if envHome := os.Getenv("HOME"); envHome != "" {
			homeDir = envHome
		} else if uid == 0 {
			homeDir = "/root"
		} else {
			homeDir = fmt.Sprintf("/tmp/.agy-home-%d", uid)
			_ = os.MkdirAll(homeDir, 0700)
		}
	}

	shell = resolveShell(shell)

	dataDir := customDir
	if dataDir == "" {
		candidate := filepath.Join(homeDir, ".antigravity-ctr")
		if (homeDir == "/" && uid != 0) || ensureWritableDir(candidate) != nil {
			candidate = fmt.Sprintf("/tmp/.antigravity-ctr-%d", uid)
			if err := ensureWritableDir(candidate); err != nil {
				return nil, err
			}
			// If homeDir itself is not writable, provide a writable fallback HOME
			if ensureWritableDir(homeDir) != nil {
				fallbackHome := fmt.Sprintf("/tmp/.agy-home-%d", uid)
				_ = os.MkdirAll(fallbackHome, 0700)
				homeDir = fallbackHome
			}
		}
		dataDir = candidate
	} else {
		if err := ensureWritableDir(dataDir); err != nil {
			return nil, err
		}
	}

	shimDir := filepath.Join(dataDir, "bin")
	_ = os.MkdirAll(shimDir, 0755)
	installShims(shimDir)

	workdir := resolveContainerWorkdir(homeDir)

	return &RuntimeEnv{
		UID:      uid,
		Username: username,
		HomeDir:  homeDir,
		Shell:    shell,
		Workdir:  workdir,
		DataDir:  dataDir,
		ShimDir:  shimDir,
	}, nil
}

func ensureWritableDir(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".probe-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_ = tmp.Close()
	_ = os.Remove(name)
	return nil
}

func installShims(shimDir string) {
	self, err := os.Executable()
	if err != nil || self == "" {
		return
	}
	if resolved, err := filepath.EvalSymlinks(self); err == nil && resolved != "" {
		self = resolved
	}
	for _, name := range []string{"wget", "ps", "pgrep"} {
		dst := filepath.Join(shimDir, name)
		if target, err := os.Readlink(dst); err == nil && target == self {
			continue
		}
		_ = os.Remove(dst)
		_ = os.Symlink(self, dst)
	}
}

func resolveShell(passwdShell string) string {
	candidates := []string{"/bin/bash", "/usr/bin/bash"}
	if passwdShell != "" {
		candidates = append([]string{passwdShell}, candidates...)
	}
	// Prefer bash whenever available because Antigravity install scripts use bashisms.
	for _, sh := range []string{"/bin/bash", "/usr/bin/bash"} {
		if st, err := os.Stat(sh); err == nil && !st.IsDir() && st.Mode()&0111 != 0 {
			return sh
		}
	}
	for _, sh := range candidates {
		if st, err := os.Stat(sh); err == nil && !st.IsDir() && st.Mode()&0111 != 0 {
			return sh
		}
	}
	return "/bin/sh"
}

func resolveContainerWorkdir(homeDir string) string {
	if cwd, err := os.Readlink("/proc/1/cwd"); err == nil && cwd != "" {
		if st, err := os.Stat(cwd); err == nil && st.IsDir() {
			if cwd != "/" {
				return cwd
			}
		}
	}
	if st, err := os.Stat(homeDir); err == nil && st.IsDir() {
		return homeDir
	}
	return "/"
}

func lookupPasswd(uid int) (username, homeDir, shell string) {
	f, err := os.Open("/etc/passwd")
	if err != nil {
		return "", "", ""
	}
	defer f.Close()

	uidStr := strconv.Itoa(uid)
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) >= 7 && parts[2] == uidStr {
			return parts[0], parts[5], parts[6]
		}
	}
	return "", "", ""
}

// BuildSessionEnv merges container PID 1 environment (/proc/1/environ),
// current process environment, accurate user/home/shell variables,
// and appends ShimDir at the very end of PATH so system wget/ps take priority.
func (r *RuntimeEnv) BuildSessionEnv(extra map[string]string) []string {
	envMap := make(map[string]string, 64)
	var pathParts []string

	addPath := func(p string) {
		for _, seg := range strings.Split(p, ":") {
			seg = strings.TrimSpace(seg)
			if seg == "" {
				continue
			}
			exists := false
			for _, cur := range pathParts {
				if cur == seg {
					exists = true
					break
				}
			}
			if !exists {
				pathParts = append(pathParts, seg)
			}
		}
	}

	// 1. Container PID 1 environment (Dockerfile ENV + docker run -e)
	if raw, err := os.ReadFile("/proc/1/environ"); err == nil && len(raw) > 0 {
		for _, entry := range bytes.Split(raw, []byte{0}) {
			if len(entry) == 0 {
				continue
			}
			kv := string(entry)
			idx := strings.IndexByte(kv, '=')
			if idx <= 0 {
				continue
			}
			k, v := kv[:idx], kv[idx+1:]
			if strings.HasPrefix(k, "BASH_FUNC_") || k == "_" || k == "SHLVL" || k == "PWD" || k == "OLDPWD" {
				continue
			}
			if k == "PATH" {
				addPath(v)
				continue
			}
			envMap[k] = v
		}
	}

	// 2. Current docker exec process environment
	for _, kv := range os.Environ() {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		k, v := kv[:idx], kv[idx+1:]
		if strings.HasPrefix(k, "BASH_FUNC_") || k == "_" || k == "SHLVL" {
			continue
		}
		if k == "PATH" {
			addPath(v)
			continue
		}
		// Keep PID 1 specialized vars if os.Environ didn't set them, otherwise allow explicit docker exec overrides
		if _, existsInPid1 := envMap[k]; !existsInPid1 || (k != "HOSTNAME") {
			envMap[k] = v
		}
	}

	// 3. Standard system dirs + fallback shim dir at the VERY END of PATH
	addPath("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	// Remove shimDir if present earlier so it is strictly last
	filtered := make([]string, 0, len(pathParts)+1)
	for _, seg := range pathParts {
		if seg != r.ShimDir {
			filtered = append(filtered, seg)
		}
	}
	filtered = append(filtered, r.ShimDir)

	envMap["PATH"] = strings.Join(filtered, ":")
	envMap["HOME"] = r.HomeDir
	envMap["USER"] = r.Username
	envMap["LOGNAME"] = r.Username
	envMap["SHELL"] = r.Shell
	if _, ok := envMap["LANG"]; !ok {
		envMap["LANG"] = "C.UTF-8"
	}

	for k, v := range extra {
		if k == "PATH" {
			envMap["PATH"] = v + ":" + r.ShimDir
		} else {
			envMap[k] = v
		}
	}

	out := make([]string, 0, len(envMap))
	for k, v := range envMap {
		out = append(out, k+"="+v)
	}
	return out
}
