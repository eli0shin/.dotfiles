function orchestrate-pi --description "Start Pi with a new orchestration session ID"
    set -l orchestration_id (uuidgen); or return
    set -e OPENCODE_ORCHESTRATION_SESSION_ID
    set -e OPENCODE_PARENT_ORCHESTRATION_SESSION_ID
    set -e OPENCODE_LAUNCH_ORCHESTRATION_SESSION_ID
    # Pi takes the role from this launch-only variable and removes it, then
    # exports PI_ORCHESTRATION_SESSION_ID to its own tool shells. An inherited
    # PI_ORCHESTRATION_SESSION_ID never gives a Pi the role.
    set -lx PI_LAUNCH_ORCHESTRATION_SESSION_ID $orchestration_id
    pi $argv
end
