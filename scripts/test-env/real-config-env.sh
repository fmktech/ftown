# Shell side of the test environment isolation. Source it from bash or zsh.
# The variable list is real-config-env.txt, shared with real-config-env.mjs.
# shellcheck shell=bash
__real_config_env_list="$(cd "$(dirname "${BASH_SOURCE[0]:-${(%):-%x}}")" && pwd)/real-config-env.txt"

# Unset every exported variable that can name a real configuration folder.
# Fails, so callers can stop, when the list cannot be read.
drop_real_config_env() {
  local __names __name
  __names="$(awk '
    /^[ \t]*(#|$)/ { next }
    { gsub(/\*/, "[A-Za-z0-9_]*"); patterns[++count] = "^" $1 "$" }
    END {
      if (!count) exit 1
      for (name in ENVIRON) if (name ~ /^[A-Za-z_][A-Za-z0-9_]*$/)
        for (i = 1; i <= count; i++) if (name ~ patterns[i]) { print name; break }
    }' "$__real_config_env_list")" || { echo "Cannot read $__real_config_env_list" >&2; return 1; }
  for __name in $(printf '%s\n' "$__names"); do unset "$__name"; done
}

# Replaces the CURRENT shell with <cmd> in a scratch HOME: call it only in a
# subshell, `( run_isolated ... )`, or as `run_isolated ... &`, whose subshell
# becomes the command itself, so `$!` is its PID. Pass settings that a test
# wants on purpose through `env NAME=value <cmd...>`.
run_isolated() { # <home> <tmux dir> <cmd...>
  local home="$1" tmuxdir="$2"; shift 2
  drop_real_config_env || exit 1
  cd "$home" || exit 1
  export HOME="$home" USERPROFILE="$home" FTOWN_DATA_DIR="$home/.ftown/data" TMUX_TMPDIR="$tmuxdir"
  exec "$@"
}
