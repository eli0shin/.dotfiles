# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Personal dotfiles managed with GNU Stow. The `dot` CLI handles all operations.

## Common Commands

```bash
dot                   # Full setup: brew, packages, stow, services, system settings
dot stow              # Create symlinks to ~ (runs merge first)
dot stow --clean      # Remove dirs before stowing (use when stow conflicts)
dot unstow            # Remove symlinks
dot update            # Pull repo and run setup
dot doctor            # Check installation health
dot merge             # Merge config files (*.base.json -> *.json, *.base.md -> *.md)
dot edit              # Open dotfiles in $EDITOR
dot benchmark-shell [-r N] [-v]  # Benchmark Fish shell startup performance
dot completions       # Generate Fish shell completions for the dot command

# Package management
dot package add <pkg>                      # Add brew package (auto-detects cask)
dot package add <name> "<install-script>"  # Add bash package with custom installer
dot package add <pkg> --personal           # Add to Brewfile.personal
dot package add <pkg> --work               # Add to Brewfile.work
dot package remove <pkg>
dot package list

# System settings (reads from settings/*.json)
dot service start     # Start brew services from services.json
dot pmset apply       # Apply power management settings
dot defaults apply    # Apply macOS defaults
dot keyboard apply    # Apply keyboard remappings
dot automount apply   # Apply macOS network automounts

# Backup/restore
dot backup            # Backup existing configs before stow
dot restore --merge   # Restore only files not in dotfiles repo
```

## Architecture

### Directory Structure

- `dot` - Main CLI script (bash)
- `home/` - Configs that get symlinked to `~` via stow
- `packages/` - Brewfile and bash-packages.json (with profile variants)
- `settings/` - System settings: services.json, pmset.json, defaults.json, keyboard.json, automounts.json
- `scripts/` - Helper scripts (merge-config.sh, git-hook-merge.sh)
- `.dotprofile` - Machine profile ("work" or "personal"), gitignored

### Config Merging System

The repo uses a layered config system for JSON and Markdown files that need machine-specific customization:

```
*.base.json  ->  *.json (generated, gitignored; home/ and settings/)
*.base.md    ->  *.md   (generated, gitignored; home/ only)
```

Merge order: `base` -> `{profile}` -> `local`

Example for `settings.base.json`:
1. `settings.base.json` (committed)
2. `settings.work.json` or `settings.personal.json` (committed, optional)
3. `settings.local.json` (gitignored, optional)

Arrays concatenate, objects deep merge. Run `dot merge` or `dot stow` to regenerate.

Markdown layers are appended in the same order, each after a blank line. An empty or whitespace-only layer adds nothing, so empty profile variants leave the output identical to the base. Example: `home/.pi/agent/AGENTS.base.md` + `AGENTS.work.md`/`AGENTS.personal.md` + `AGENTS.local.md` -> `AGENTS.md`. Edit the layers, never the generated `AGENTS.md`. Directories with an allowlist `.gitignore` (such as `home/.pi/agent/`) must allow the base and profile layers, not the generated file.

### Skill Folders

Agent skills live in three folders under `home/.agents/`:
- `skills/` - global; Pi discovers `~/.agents/skills` on every machine
- `skills-work/` - work-only; loaded through `skills` in `home/.pi/agent/settings.work.json`
- `skills-personal/` - personal-only; loaded through `skills` in `home/.pi/agent/settings.personal.json`

The profile folders are siblings of `skills/`, not inside it, because Pi discovers `SKILL.md` recursively under `~/.agents/skills`.

### Package Management

Two package types with profile variants:
- **Brew packages**: `packages/Brewfile`, `Brewfile.personal`, `Brewfile.work`
- **Bash packages**: `packages/bash-packages.json`, `bash-packages.personal.json`, `bash-packages.work.json`

### Git Hooks

Auto-installed hooks run `dot merge` on checkout/merge to regenerate config files.

## Key Files

- `home/.claude/settings.base.json` - Claude Code settings (base layer)
- `home/.pi/agent/AGENTS.base.md` - Pi global agent instructions (base layer; `AGENTS.work.md`/`AGENTS.personal.md` are the profile layers)
- `home/.config/opencode/config.base.json` - OpenCode settings (base layer)
- `settings/defaults.base.json` - macOS defaults (Finder, Dock, etc.)
- `settings/keyboard.base.json` - Key remappings (e.g., caps_lock → escape)
- `settings/services.base.json` - Brew services to auto-start (an entry's `platforms` list, such as `["darwin"]`, limits where it runs)
- `packages/Brewfile` - Core brew packages
