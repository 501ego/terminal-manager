# The prompt of the app for bash, run after `BASH_TITLE_HOOK` at every prompt: starts the Python environment of the
# folder (`__tm_opt` with `v`) and draws a prompt whose first line the app covers with its chips (with `c`).
[[ -n $__tm_q ]] || {
  __tm_q=1
  # REPLY: the first of the given files found in this folder or in one above it, below the home folder.
  __tm_near() {
    local d=$PWD f
    while [[ -n $d && $d != "$HOME" ]]; do
      for f; do [[ -e $d/$f ]] && { REPLY=$d/$f; return 0; }; done
      d=${d%/*}
    done
    return 1
  }
  # Does what the `activate` of environment $1 does, without running that script.
  __tm_enter() {
    local b=$1/bin
    [[ -d $b ]] || b=$1/Scripts
    [[ -d $b ]] || return
    export VIRTUAL_ENV=$1
    __tm_auto=$1 __tm_bin=$b PATH=$b:$PATH
    # The prompt of the app has a chip for it.
    [[ $__tm_opt == *c* ]] || { __tm_ps=$PS1; PS1="(${1##*/}) $PS1"; }
    hash -r
    deactivate() {
      PATH=:$PATH: PATH=${PATH/":$__tm_bin:"/:}
      PATH=${PATH#:} PATH=${PATH%:}
      unset VIRTUAL_ENV VIRTUAL_ENV_PROMPT
      __tm_auto=
      [[ $__tm_opt == *c* ]] || PS1=$__tm_ps
      hash -r
      [[ $1 == nondestructive ]] || unset -f deactivate
    }
  }
  __tm_made_here() {
    local f=$1/bin/activate text at=$1
    [[ -f $f ]] || f=$1/Scripts/activate
    [[ -f $f ]] && text=$(<"$f") || return
    [[ $OSTYPE != msys ]] || at=$(cygpath -w "$1")
    [[ $text == *"$at"* || $text == *"$(cd -P "$1" && command pwd)"* ]]
  }
  __tm_venv() {
    local v=
    __tm_near .venv/pyvenv.cfg venv/pyvenv.cfg env/pyvenv.cfg && v=${REPLY%/*}
    # One the user ended does not start again until the folder is left.
    [[ -n $__tm_was && -z $VIRTUAL_ENV ]] && __tm_off=$__tm_was
    [[ -n $__tm_auto && $VIRTUAL_ENV == "$__tm_auto" && $v != "$__tm_auto" ]] && deactivate
    [[ $v == "$__tm_off" ]] || __tm_off=
    if [[ -n $v && -z $VIRTUAL_ENV$__tm_off && ${CONDA_DEFAULT_ENV:-base} == base ]]; then
      # An environment that came inside a repository or an archive, or is of someone else, could replace any command:
      # only by hand. One made here has its own folder written in its scripts.
      if [[ -O $v/pyvenv.cfg ]] && __tm_made_here "$v" && ! command git -c core.fsmonitor=false -C "${v%/*}" ls-files --error-unmatch -- "${v##*/}/pyvenv.cfg" &>/dev/null; then
        __tm_enter "$v"
      else
        __tm_off=$v
      fi
    fi
    __tm_was=$VIRTUAL_ENV
  }
  # REPLY: the version of the first of the given commands that exists.
  __tm_ver() {
    local c
    for c; do
      type -P "$c" >/dev/null || continue
      REPLY=$(command "$c" --version 2>/dev/null </dev/null)
      REPLY=${REPLY##* }
      [[ $REPLY =~ ^v?[0-9][0-9A-Za-z.+-]*$ ]] && return
    done
    REPLY=
  }
  __tm_env() {
    local py= node= conda=$CONDA_DEFAULT_ENV key=$PATH
    [[ $conda != base ]] || conda=
    # Choosing a version changes PATH, but not in managers that choose one for each folder, nor in fnm, which moves a
    # link that PATH already has.
    [[ $PATH != */shims* && $PATH != *.volta* ]] || key+=:$PWD
    [[ $__tm_key == "$key" && $PATH != *fnm_multishells* ]] || __tm_key=$key __tm_py= __tm_node=
    if [[ -n $VIRTUAL_ENV$conda ]] || __tm_near pyproject.toml requirements.txt setup.py setup.cfg Pipfile environment.yml .python-version {.venv,venv,env}/pyvenv.cfg || compgen -G '*.py' >/dev/null; then
      [[ -n $__tm_py ]] || { __tm_ver python python3; __tm_py=${REPLY:--}; }
      py=${__tm_py#-}
    fi
    if __tm_near package.json .nvmrc .node-version; then
      [[ -n $__tm_node ]] || { __tm_ver node; __tm_node=${REPLY:--}; }
      node=${__tm_node#-}
    fi
    local all="${VIRTUAL_ENV//|/}|${conda//|/}|$py|$node|${USER:-$USERNAME}@${HOSTNAME%%.*}"
    printf '\033]7771;E|%s\007' "${all//[^[:print:]]/}"
  }
  __tm_arrow=❯
  # In a locale without it, bash would count its bytes as columns.
  (( ${#__tm_arrow} == 1 )) || __tm_arrow='>'
  (( EUID )) || __tm_arrow='#'
}
[[ $__tm_opt != *v* ]] || __tm_venv
[[ $__tm_opt != *c* ]] || {
  __tm_env
  (( __tm_x )) && __tm_color=31 || __tm_color=32
  __tm_l=${PWD/#"$HOME"/'~'}${__tm_b:+ git:($__tm_b)}
  __tm_l=${__tm_l//[^[:print:]]/}
  # Of one row, which is what the chips cover.
  __tm_l=${__tm_l:0:${COLUMNS:-80}-1}
  PS1='\[\e[0m\]\n\[\e]7771;P\a\e[2m\]${__tm_l}\n\[\e[0;1;${__tm_color}m\]${__tm_arrow}\[\e[0;1m\] '
}
