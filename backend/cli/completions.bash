#!/bin/bash

# Bash completions for all CLI tools in the backend/cli/ directory
# Source this file to enable tab completion for all CLI scripts

CLI_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

register_completion() {
    local script_name="$1"
    local completion_function="$2"
    
    # Array of common ways the script might be called
    local paths=(
        "$script_name"
        "./$script_name"
        "$CLI_DIR/$script_name"
        "backend/cli/$script_name"
        "./backend/cli/$script_name"
    )
    
    for path in "${paths[@]}"; do
        complete -F "$completion_function" "$path"
    done
}

# Completion for db-ingest.sh - complete with SQL dump files
_db_ingest_completion() {
    local cur="${COMP_WORDS[COMP_CWORD]}"
    case $COMP_CWORD in
        1)
            # First argument: complete with SQL dump files and directories
            COMPREPLY=($(compgen -f -X '!*.@(sql|dump|bak|psql)' -- "$cur"))
            COMPREPLY+=($(compgen -d -- "$cur"))
            ;;
        *)
            # No completion for additional arguments
            COMPREPLY=()
            ;;
    esac
}

_generic_file_completion() {
    local cur="${COMP_WORDS[COMP_CWORD]}"
    COMPREPLY=($(compgen -f -- "$cur"))
}

echo "CLI completions loaded for:"

register_completion "db-ingest.sh" "_db_ingest_completion"
echo "  - db-ingest.sh (SQL dump files)"
