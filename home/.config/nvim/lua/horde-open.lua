local M = {}

local function is_link(path)
  local scheme = path:match '^(%a[%w+.-]*):'
  scheme = scheme and scheme:lower()
  return scheme == 'http' or scheme == 'https' or scheme == 'mailto'
end

function M.setup()
  if vim.env.HC_TERMINAL_ID == nil or vim.env.HC_TERMINAL_ID == '' then
    return
  end
  local default_open = vim.ui.open
  vim.ui.open = function(path, opt)
    if (opt == nil or opt.cmd == nil) and type(path) == 'string' and is_link(path) then
      return default_open(path, vim.tbl_extend('force', opt or {}, { cmd = { 'horde-open' } }))
    end
    return default_open(path, opt)
  end
end

return M
