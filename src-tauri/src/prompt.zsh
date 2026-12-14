# Only the host's login shell receives this temporary ZDOTDIR.
typeset -g _twb_state="${ZDOTDIR%.startup}.cwd"
if (( ${+TWB_ORIGINAL_ZDOTDIR} )); then
  export ZDOTDIR=$TWB_ORIGINAL_ZDOTDIR
else
  unset ZDOTDIR
fi
unset TWB_ORIGINAL_ZDOTDIR
[[ ! -r "${ZDOTDIR-$HOME}/.zshenv" ]] || source "${ZDOTDIR-$HOME}/.zshenv"
_twb_prompt_state() {
  emulate -L zsh
  builtin print -rn -- "$PWD" 2>/dev/null >| "$_twb_state" || true
}
typeset -ga precmd_functions
precmd_functions+=(_twb_prompt_state)

# Scoped to this shell. An explicit settings file or non-interactive invocation wins.
typeset -g _twb_settings="${_twb_state%.cwd}.claude.json"
function claude {
  local arg
  for arg in "$@"; do
    case "$arg" in
      --settings|--settings=*|-p|--print|--help|-h|--version|-v|--)
        command claude "$@"; return $? ;;
    esac
  done
  case "$1" in
    auth|mcp|agents|plugin|update|doctor|install|config|remote-control|setup-token)
      command claude "$@"; return $? ;;
  esac
  command claude "$@" --settings "$_twb_settings"
}
