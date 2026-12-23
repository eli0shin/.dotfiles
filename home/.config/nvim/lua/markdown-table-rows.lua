-- render-markdown hides a table row that is too wide for the window and draws its wrapped copy as virtual lines above
-- the next visible line. Neovim gives virtual lines no number, sends clicks on them to that next line, and redraws once
-- with both the row and its copy when the cursor enters or leaves the row. This makes those rows act like normal ones.
-- The row under the cursor still shows its raw text, which the author considers part of wrapping:
-- https://github.com/MeanderingProgrammer/render-markdown.nvim/issues/692
local M = {}

---@param buf integer
local function decorator(buf)
  local ui = package.loaded['render-markdown.core.ui']
  return ui and ui.cache[buf]
end

-- The table border drawn with a row belongs to the row, but its number goes beside the row's text.
local function text_line(lines)
  for i, line in ipairs(lines) do
    for _, chunk in ipairs(line) do
      if chunk[1]:find('│', 1, true) then
        return i
      end
    end
  end
  return 1
end

-- Records, for each block of virtual lines, the buffer row each one stands for.
local function record_rows(visible, groups)
  local marks = vim.tbl_filter(function(mark)
    return mark.replace ~= nil
  end, visible)
  table.sort(marks, function(a, b)
    return a.start_row < b.start_row
  end)
  local g = 1
  for _, mark in ipairs(marks) do
    local group = groups[g]
    group.rows = group.rows or {}
    local numbered = text_line(mark.replace)
    for i = 1, #mark.replace do
      table.insert(group.rows, { row = mark.start_row, numbered = i == numbered })
    end
    if #group.rows >= #group.opts.virt_lines then
      g = g + 1
    end
  end
end

---@param buf integer
---@return { start_row: integer, rows: { row: integer, numbered: boolean }[] }[]
local function groups(buf)
  local current = decorator(buf)
  return vim.tbl_map(function(extmark)
    return extmark:get()
  end, current and current.generated or {})
end

-- The number for the virtual line 'statuscolumn' is drawing. Neovim makes the window it draws the current one.
function M.number()
  local win = vim.api.nvim_get_current_win()
  for _, group in ipairs(groups(vim.api.nvim_win_get_buf(win))) do
    if group.start_row == vim.v.lnum - 1 then
      local line = group.rows[-vim.v.virtnum]
      if line and line.numbered then
        local lnum = line.row + 1
        local distance = math.abs(lnum - vim.api.nvim_win_get_cursor(win)[1])
        -- like Neovim, the cursor line shows its own number when 'number' is set too
        local relative = vim.wo[win].relativenumber and not (distance == 0 and vim.wo[win].number)
        return relative and distance or lnum
      end
    end
  end
  return ''
end

-- The buffer row under the mouse, when the mouse is on a virtual table row.
local function clicked()
  local mouse = vim.fn.getmousepos()
  if mouse.winid == 0 or mouse.winrow == 0 then
    return
  end
  local win = mouse.winid
  local view = vim.api.nvim_win_call(win, vim.fn.winsaveview)
  local top = view.topline - 1
  local count = vim.api.nvim_buf_line_count(vim.api.nvim_win_get_buf(win))
  local function height(from, to)
    -- A wrapped row that ends the file is drawn below the last line, above a line that doesn't exist.
    local before = to < count and { start_row = from, end_row = to, end_vcol = 0 } or { start_row = from }
    return vim.api.nvim_win_text_height(win, before).all
  end
  local info = vim.fn.getwininfo(win)[1]
  local above = height(top, top) - view.topfill
  for _, group in ipairs(groups(vim.api.nvim_win_get_buf(win))) do
    if group.start_row >= top and group.start_row <= info.botline then
      local last = info.winbar + height(top, group.start_row) - above
      local line = group.rows[mouse.winrow - last + #group.rows]
      if line then
        return win, line.row
      end
    end
  end
end

function M.click()
  local win, row = clicked()
  if win and row then
    vim.api.nvim_set_current_win(win)
    vim.api.nvim_win_set_cursor(win, { row + 1, 0 })
  end
end

local function release(self, ns)
  if self.held then
    vim.api.nvim_buf_del_extmark(self.buf, ns, self.held)
    self.held = nil
  end
end

-- The raw row under the cursor can be shorter than its wrapped copy. Blank lines make up the difference, so the text
-- below stays put.
local function hold_height(self, ns)
  release(self, ns)
  local win = vim.api.nvim_get_current_win()
  if vim.api.nvim_win_get_buf(win) ~= self.buf then
    return
  end
  local row = vim.api.nvim_win_get_cursor(win)[1] - 1
  for _, extmark in ipairs(self.marks) do
    local mark = extmark:get()
    if mark.replace and mark.start_row == row then
      local raw = vim.api.nvim_win_text_height(win, { start_row = row, end_row = row, start_vcol = 0 }).all
      local missing = #mark.replace - raw
      if missing > 0 then
        local blank = {}
        for i = 1, missing do
          blank[i] = { { '' } }
        end
        self.held = vim.api.nvim_buf_set_extmark(self.buf, ns, row, 0, { virt_lines = blank })
      end
      return
    end
  end
end

function M.setup()
  -- render-markdown lays out 10 lines around the window, sizes a table from the rows among them, and starts over when
  -- scrolling leaves them, which moves the text. A wide margin puts whole tables in, and starting over out of the way.
  local env = require 'render-markdown.lib.env'
  local range = env.range
  env.range = function(buf, win, margin)
    return range(buf, win, margin > 0 and 200 or 0)
  end

  local replacements = require 'render-markdown.lib.replacements'
  local resolve = replacements.resolve
  replacements.resolve = function(visible, line_count)
    local result = resolve(visible, line_count)
    record_rows(visible, result)
    return result
  end

  local Decorator = require 'render-markdown.lib.decorator'
  local display = Decorator.display
  Decorator.display = function(self, ns, hide)
    display(self, ns, hide)
    hold_height(self, ns)
  end

  -- render-markdown clears its whole namespace after this, and Neovim then hands the same ids out again.
  local clear = Decorator.clear
  Decorator.clear = function(self, ns)
    release(self, ns)
    clear(self, ns)
  end

  local group = vim.api.nvim_create_augroup('markdown-table-rows', { clear = true })
  -- render-markdown waits for the event loop, which lets Neovim draw a frame with the old marks first.
  vim.api.nvim_create_autocmd('CursorMoved', {
    group = group,
    callback = function(args)
      local current = decorator(args.buf)
      if not current or current:initial() or not require('render-markdown.state').get(args.buf).enabled then
        return
      end
      local ui = require 'render-markdown.core.ui'
      local updater = ui.updater.new(args.buf, vim.api.nvim_get_current_win(), false)
      if not updater:changed() then
        updater:run()
      end
    end,
  })

  vim.keymap.set('n', '<LeftMouse>', function()
    return clicked() and "<Cmd>lua require('markdown-table-rows').click()<CR>" or '<LeftMouse>'
  end, { expr = true, desc = 'Click, including on wrapped markdown table rows' })
end

return M
