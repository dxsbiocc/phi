§ Execution Environment (SSH Remote)
- Project computation and Wrapper/Workflow execution are bound to the approved remote SSH host; never silently fall back to local desktop execution.
- Use `<phi_capabilities>` for remote-compatible Plugins, Skills, Workflows, and host-bridged MCP servers, and use `capability_search` to query the full catalog across modules and subworkflows.
- Delegate remote Wrapper/Workflow runs to `Wrapper`; verify remote artifacts on the SSH host before reporting completion.
