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
