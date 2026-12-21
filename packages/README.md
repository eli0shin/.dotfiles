# Packages

Package management for Homebrew, bash-installed tools, and npm registry packages installed globally with Bun.

## Files

- `Brewfile` - Core packages for all machines (work + personal)
- `Brewfile.personal` - Personal apps (Mac App Store, Go tools) - skip on work machines
- `Brewfile.work` - Work-only Homebrew packages
- `bash-packages.json` - Core packages installed by custom shell commands
- `bash-packages.personal.json` - Personal-only custom shell packages
- `bash-packages.work.json` - Work-only custom shell packages
- `npm-packages` - Core npm registry package specifications installed globally with Bun, one per line (for example, `prettier` or `@opencode-ai/cli@next`)
- `npm-packages.personal` - Personal-only npm registry packages
- `npm-packages.work` - Work-only npm registry packages
- `npm-packages.trusted` - Registry packages that require lifecycle scripts during installation

## Usage

### Install core packages
```bash
brew bundle --file=~/.dotfiles/packages/Brewfile
```

### Install personal packages
```bash
brew bundle --file=~/.dotfiles/packages/Brewfile.personal
```

### Install everything
```bash
brew bundle --file=~/.dotfiles/packages/Brewfile
brew bundle --file=~/.dotfiles/packages/Brewfile.personal
```

### Update Brewfile from installed packages
```bash
brew bundle dump --file=~/.dotfiles/packages/Brewfile --force
```

## Adding packages

Use the `dot` CLI:
```bash
dot package add <package>    # Adds to Brewfile and installs
dot package add <package> --npm # Adds to npm-packages and installs with bun add -g
dot package add '@opencode-ai/cli@next' --npm # Installs the package's next release
dot package remove <package> # Removes from Brewfile and uninstalls
dot package list             # Shows Brewfile contents
```

Or manually edit the package files and run `dot package install`.
Add a registry package name to `npm-packages.trusted` only when it requires lifecycle scripts. Bun does not transfer this trust to aliases or other package sources.

### Platform-specific bash packages

Bash packages may override `install` and/or `update` for `darwin` and `linux`:

```json
{
  "command": "example",
  "install": "common install command",
  "platforms": {
    "darwin": { "install": "macOS install command" },
    "linux": { "install": "Linux install command" }
  }
}
```

Missing or empty platform commands fall back to the top-level command. A package with no top-level `install` or `update` is used only on the platforms it lists; elsewhere it is skipped without a warning (`aerospace` on Linux). If a package used on this platform has no install command, it is skipped with a warning.
