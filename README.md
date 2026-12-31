# carve-lsp

[![CI](https://img.shields.io/github/actions/workflow/status/markup-carve/carve-lsp/ci.yml?branch=main&label=CI)](https://github.com/markup-carve/carve-lsp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@markup-carve/carve-lsp)](https://www.npmjs.com/package/@markup-carve/carve-lsp)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Language server for Carve 0.2 documents. It uses the Carve 0.2 JavaScript engine (`@markup-carve/carve`) to provide diagnostics, navigation, completion, and formatting. The [guide](docs/guide.md#carve-02) lists what changed from 0.1. See the [Carve documentation](https://markup-carve.github.io/carve/).

Editor support includes diagnostics, completion, navigation, rename, formatting, and quick fixes.

## Install

Requires Node.js 20.19 or later.

```sh
npm install -g @markup-carve/carve-lsp
```

## Usage

```sh
carve-lsp --stdio
```

## Documentation

- [Carve documentation](https://markup-carve.github.io/carve/)
- [Guide](docs/guide.md)
- [Documentation index](docs/README.md)
- [Contributing and development](docs/development.md)
