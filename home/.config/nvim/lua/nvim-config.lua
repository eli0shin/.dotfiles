-- Set to true if you have a Nerd Font installed
vim.g.have_nerd_font = true

-- [[ Setting options ]]
-- See `:help vim.opt`
-- NOTE: You can change these options as you wish!
--  For more options, you can see `:help option-list`

-- Make line numbers default
vim.opt.number = true
-- You can also add relative line numbers, to help with jumping.
--  Experiment for yourself to see if you like it!
vim.opt.relativenumber = true
-- Size the number column to the widest number instead of reserving 3 digits.
vim.opt.numberwidth = 1
-- Right-align every number, so the current line's absolute number sits in the
-- same column as the relative ones (the built-in column left-aligns it).
-- Virtual lines have no number of their own, so wrapped markdown table rows supply one, the cursor's row included.
vim.opt.statuscolumn = table.concat {
  '%s%=%{%&number || &relativenumber',
  [[ ? (v:virtnum < 0 || v:relnum == 0 ? v:lua.require('markdown-table-rows').number() : "%l ")]],
  ' : ""%}',
}

-- Enable mouse mode, can be useful for resizing splits for example!
vim.opt.mouse = 'a'

-- Don't show the mode, since it's already in the status line
vim.opt.showmode = false

-- Sync clipboard between OS and Neovim.
-- Use OSC 52 only in remote (SSH) sessions.
-- Locally, Neovim finds the system clipboard tool (pbcopy/pbpaste on macOS).
-- See `:help 'clipboard'` and `:help clipboard-osc52`.
if vim.env.SSH_CONNECTION ~= nil then
  vim.g.clipboard = 'osc52'
end
vim.opt.clipboard = 'unnamedplus'

-- Enable break indent
vim.opt.breakindent = true

-- Case-insensitive searching UNLESS \C or one or more capital letters in the search term
vim.opt.ignorecase = true
vim.opt.smartcase = true

-- Draw signs in the number column instead of a separate column
vim.opt.signcolumn = 'number'

-- Set update time (affects CursorHold event and swap file writing)
-- Higher values improve performance, lower values improve responsiveness
vim.opt.updatetime = 250

-- Decrease mapped sequence wait time
-- Displays which-key popup sooner
vim.opt.timeoutlen = 250

-- Configure how new splits should be opened
vim.opt.splitright = true
vim.opt.splitbelow = true

-- Sets how neovim will display certain whitespace characters in the editor.
--  See `:help 'list'`
--  and `:help 'listchars'`
vim.opt.list = true
vim.opt.listchars = 'tab:> ,trail:·,nbsp:+'

-- Preview substitutions live, as you type!
vim.opt.inccommand = 'split'

-- Show which line your cursor is on
vim.opt.cursorline = true

-- Minimal number of screen lines to keep above and below the cursor.
vim.opt.scrolloff = 10

-- Set highlight on search, but clear on pressing <Esc> in normal mode
vim.opt.hlsearch = true

-- -- disable netrw at the very start of your init.lua
-- vim.g.loaded_netrw = 1
-- vim.g.loaded_netrwPlugin = 1

-- optionally enable 24-bit colour
vim.opt.termguicolors = true

-- disable annoying swap file things
vim.opt.swapfile = false
vim.opt.backup = false
vim.opt.undodir = os.getenv 'HOME' .. '/.vim/undodir'
vim.opt.undofile = true

-- set the tab width to 2
vim.opt.tabstop = 2
vim.opt.shiftwidth = 2
vim.opt.softtabstop = 2
vim.opt.expandtab = false

vim.opt.smartindent = true

-- disable pesky messages that require pressing enter
-- vim.opt.messagesopt = { 'wait:0', 'history:500' }
