-- Run from the repo root: nvim --headless -u NONE -l tests/horde-open.lua
vim.opt.rtp:prepend(vim.fn.getcwd() .. '/home/.config/nvim')
local commands = {}
vim.system = function(argv)
  commands[#commands + 1] = argv
  return {
    wait = function()
      return { code = 0, stdout = '', stderr = '' }
    end,
  }
end

local default_open = vim.ui.open
local horde_open = require 'horde-open'

local function opened(path, opt)
  commands = {}
  vim.ui.open(path, opt)
  assert(#commands == 1, vim.inspect(commands))
  return commands[1]
end

vim.env.HC_TERMINAL_ID = nil
horde_open.setup()
assert(vim.ui.open == default_open, 'ordinary terminals must keep the default vim.ui.open')
vim.env.HC_TERMINAL_ID = ''
horde_open.setup()
assert(vim.ui.open == default_open, 'an empty HC_TERMINAL_ID is not a herdr-core terminal')

vim.env.HC_TERMINAL_ID = 'test-open'
horde_open.setup()
for _, url in ipairs { 'https://example.com/a?b=c', 'http://example.com', 'HTTPS://example.com', 'mailto:someone@example.com' } do
  local argv = opened(url)
  assert(vim.deep_equal(argv, { 'horde-open', url }), vim.inspect(argv))
end
for _, path in ipairs { 'file:///tmp/a.txt', '/tmp/a.txt', 'ftp://example.com', 'httpx://example.com' } do
  local argv = opened(path)
  assert(argv[1] ~= 'horde-open', path .. ' must use the default opener: ' .. vim.inspect(argv))
end
local argv = opened('https://example.com', { cmd = { 'firefox' } })
assert(vim.deep_equal(argv, { 'firefox', 'https://example.com' }), 'an explicit cmd must win: ' .. vim.inspect(argv))

print 'PASS: inside a herdr-core terminal vim.ui.open sends http, https and mailto links to horde-open, and leaves the rest alone'
vim.cmd 'qa!'
