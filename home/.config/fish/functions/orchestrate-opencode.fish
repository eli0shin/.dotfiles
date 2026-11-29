function orchestrate-opencode --description "Start OpenCode with a new orchestration session ID"
    set -l orchestration_id (uuidgen); or return
    set -e PI_ORCHESTRATION_SESSION_ID
    set -e PI_PARENT_ORCHESTRATION_SESSION_ID
    set -e PI_LAUNCH_ORCHESTRATION_SESSION_ID
    # OpenCode takes the role from this launch-only variable and exports
    # OPENCODE_ORCHESTRATION_SESSION_ID to its own tool shells. An inherited
    # OPENCODE_ORCHESTRATION_SESSION_ID never gives an OpenCode the role.
    set -lx OPENCODE_LAUNCH_ORCHESTRATION_SESSION_ID $orchestration_id
    opencode --standalone $argv
end
