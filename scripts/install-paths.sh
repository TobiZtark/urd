# Sourced by the install scripts.

# Is every folder from / down to this one owned by root and closed to other writers?
# Whoever can write to a folder can rename what's inside it, whoever owns that: a root-owned
# /usr/local/lib/urd inside a /usr/local/lib of yours could be swapped for something else.
# Prints the first unsafe folder, and fails. URD_TRUSTED_UID is for tests.
unsafe_parent() {
  local p="$1" d uid mode
  while [[ ! -e "$p" ]]; do p=$(dirname "$p"); done
  d="$p"
  while :; do
    if [[ "$(uname)" == "Darwin" ]]; then uid=$(/usr/bin/stat -L -f %u "$d"); mode=$(/usr/bin/stat -L -f %Mp%Lp "$d"); else uid=$(stat -L -c %u "$d"); mode=$(stat -L -c %a "$d"); fi
    # Group or others may write (and it isn't a sticky folder such as /tmp).
    if [[ "$uid" != "${URD_TRUSTED_UID:-0}" && "$uid" != 0 ]] || { (( (8#$mode & 8#22) != 0 )) && (( (8#$mode & 8#1000) == 0 )); }; then
      echo "$d"; return 1
    fi
    [[ "$d" == "/" ]] && return 0
    d=$(dirname "$d")
  done
}

# Fill in the launcher: write_launcher TEMPLATE OUT LIB ETC VAR SOCK
write_launcher() {
  sed -e "s#@LIB@#$3#g" -e "s#@ETC@#$4#g" -e "s#@VAR@#$5#g" -e "s#@SOCK@#$6#g" "$1" > "$2"
  chmod 755 "$2"
}
