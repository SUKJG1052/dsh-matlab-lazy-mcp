# Third-party notices

This plugin redistributes a Windows-only runtime subset of MathWorks Agentic
Toolkits v1 under `vendor/matlab-agentic-toolkits/v1`:

- `bin/matlab-mcp-server.exe` — the official MATLAB MCP Server binary.
- `toolkits/matlab-agentic-toolkit/tools-catalog/matlab-core/tools.json` —
  the MATLAB core tool extension manifest (tools catalog VERSION 0.1.0).
- `toolkits/simulink-agentic-toolkit/tools/tools.json` — the Simulink tool
  extension manifest (tools VERSION 1.0.38, toolkit release 2026.12.b).
- The corresponding `LICENSE.md` files and the third-party notices under
  `toolkits/matlab-mcp-server/licenses/`.

Upstream projects:

- MATLAB Agentic Toolkit: <https://github.com/matlab/matlab-agentic-toolkit>
- Simulink Agentic Toolkit: <https://github.com/matlab/simulink-agentic-toolkit>
- MATLAB MCP Server: <https://github.com/matlab/matlab-mcp-server>

Copyright 2025-2026 The MathWorks, Inc. All rights reserved. The MathWorks
license terms in the included `LICENSE.md` files apply. In particular,
redistribution and use are permitted only for use in conjunction with
MathWorks products and service offerings, and the copyright notices,
conditions, and disclaimers must be retained. The MATLAB MCP Server includes
third-party components governed by the files under
`toolkits/matlab-mcp-server/licenses/`.

The `skills/` directory contains copies of these MathWorks Agentic Toolkit
skill bundles:

- `matlab-agentic-toolkit`: `matlab-core` (6 skills).
- `simulink-agentic-toolkit`: `model-based-design-core` (12 skills).

Each `SKILL.md` includes the license URL in its frontmatter.

Not bundled: MATLAB itself, MATLAB add-on installers (`.mltbx`), cross-platform
binaries, toolkit `.git` history, documentation and source trees, or the
MATLAB-side implementation files from `matlab-agentic-toolkits/v1`. MATLAB and
the installed MATLAB Add-Ons remain separately licensed and installed. The
local upstream reference checkout used during development is not part of the
npm package or the version-controlled release.

## npm dependencies

Runtime npm dependencies are installed from the npm registry as separate
packages and are not bundled in the published tarball. `@deepseek-ai/schemastery`
is a peer dependency provided by the DSH profile.

### yaml

Used to parse the YAML frontmatter of bundled skills.

- Package: `yaml` `^2.9.1` (version 2.9.1 inspected for this notice)
- Source: <https://github.com/eemeli/yaml>
- Author: Eemeli Aro <eemeli@gmail.com>
- License: ISC

The ISC notice shipped in the package's `LICENSE` file reads:

```text
Copyright Eemeli Aro <eemeli@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```
