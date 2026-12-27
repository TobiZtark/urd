#!/bin/sh
# The urd command, as installed: scripts/install-*.sh fill in the @PLACES@.
#
# The agent decides the environment this starts in, and some variables make Node.js or the system
# load other code first (NODE_OPTIONS, LD_PRELOAD...). A hook that ran such code could answer
# "fine" to anything. So `urd hook` starts from an empty environment with only what it needs, and
# fixed places for Urd's own files. Only shell built-ins that a function can't replace come first.
case "${1:-}" in
  hook)
    exec /usr/bin/env -i \
      HOME="${HOME:-/}" PATH="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" TMPDIR="${TMPDIR:-/tmp}" \
      URD_SOCKET="@SOCK@" URD_POLICY="@ETC@/policy.yaml" URD_HOME="@VAR@" \
      "@LIB@/node" --no-warnings "@LIB@/dist/src/cli.js" "$@"
    ;;
esac
# Everything else keeps your environment (urd run and urd mcp pass it on), minus what loads code
# into Urd itself. Your own NODE_OPTIONS is handed back to the programs Urd starts.
if [ -n "${NODE_OPTIONS:-}" ]; then URD_NODE_OPTIONS="$NODE_OPTIONS"; export URD_NODE_OPTIONS; fi
unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE NODE_V8_COVERAGE OPENSSL_CONF OPENSSL_MODULES LD_PRELOAD LD_AUDIT
: "${URD_SOCKET:=@SOCK@}"
: "${URD_POLICY:=@ETC@/policy.yaml}"
: "${URD_HOME:=@VAR@}"
export URD_SOCKET URD_POLICY URD_HOME
# An agent's command in Urd's sandbox: only the part that does that, because it starts with every command.
if [ "${1:-}" = box ]; then shift; exec "@LIB@/node" --no-warnings "@LIB@/dist/src/box.js" "$@"; fi
exec "@LIB@/node" --no-warnings "@LIB@/dist/src/cli.js" "$@"
