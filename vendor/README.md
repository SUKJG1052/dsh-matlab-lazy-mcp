# Bundled MathWorks runtime subset

`matlab-agentic-toolkits/v1/` is an unmodified, Windows-only runtime subset of
the workspace installation at `<workspace>/matlab-agentic-toolkits/v1`.

The plugin starts the official MCP server with
`--extension-file=<path-to-tools.json>` for both extension manifests. The
official server's extension loader reads only those JSON definitions; the
MATLAB-side tool implementations are supplied by the separately installed
MATLAB Add-Ons (`MATLABMCPServerToolbox@0.5.0`,
`MATLABAgenticToolkit0x3AMATLABCoreTools@0.1.0`, and
`Simulink_Agentic_Toolkit@1.0.38` on the machine this bundle was built from).

Included:

- `bin/matlab-mcp-server.exe` (official MATLAB MCP Server binary)
- `toolkits/matlab-agentic-toolkit/tools-catalog/matlab-core/tools.json`
- `toolkits/simulink-agentic-toolkit/tools/tools.json`
- The three MathWorks `LICENSE.md` files and the MATLAB MCP Server
  `licenses/` third-party notices

Intentionally not included: `.git` history, `.mltbx` add-on installers,
non-Windows binaries, documentation and source trees, `state.yaml`, and the
rest of `toolkits/`. Those files are not read by the official MCP server or
this plugin at runtime, and the full original v1 installation is preserved
outside this package.

See `../THIRD_PARTY_NOTICES.md` for attribution and license details.
