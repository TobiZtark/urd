# Sourced by the install scripts, on a fresh install only: ask how Urd should start.
# Needs: URD_CLI (the urd command) and SOCK. Flags: --shadow, --no-shadow (no question asked).
# With no terminal to ask (a server, a script), Urd starts in normal mode unless --shadow is given.

choose_mode() {
  local choice=""
  for a in "$@"; do
    [[ "$a" == "--shadow" ]] && choice=1
    [[ "$a" == "--no-shadow" ]] && choice=2
  done
  if [[ -z "$choice" ]]; then
    if [[ -r /dev/tty ]] && { : < /dev/tty; } 2>/dev/null; then
      cat <<'TEXT'

How should Urd start?

  1) Shadow mode for the first 48 hours (recommended)
     Urd learns how you work before it starts asking. Everyday actions that would
     ask you (rm -rf inside a project, git clean, find -delete, writing outside the
     project) get no question from Urd (your agent's own prompts still apply). They are
     recorded and snapshotted, so urd undo still works.
     Dangerous actions are still blocked. Secrets, sending data out, publishing,
     admin rights, force pushes, pushes to protected branches, wiping databases and
     cloud deletes still ask, every time. After 48 hours Urd tells you what it saw
     and suggests a policy that fits your work.

  2) Normal mode
     Urd asks about every risky action from the start. Best if you already know
     you want full protection, or on a shared or production machine.

TEXT
      read -r -p "Choose 1 or 2 [1]: " choice < /dev/tty || choice=""
      [[ "$choice" == "2" ]] || choice=1
    else
      choice=2
    fi
  fi
  if [[ "$choice" == "1" ]]; then
    if URD_SOCKET="$SOCK" "$URD_CLI" shadow on --hours=48 --yes >/dev/null; then
      echo "Shadow mode is on for 48 hours. See what it finds: urd shadow   End it early: urd shadow off"
    else
      echo "  (Couldn't start shadow mode; start it later with: sudo urd shadow on)"
    fi
  else
    echo "Normal mode: Urd asks about risky actions from the start. For a quiet start later: sudo urd shadow on"
  fi
}
