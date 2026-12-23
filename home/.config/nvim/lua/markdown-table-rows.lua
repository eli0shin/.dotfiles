-- render-markdown hides a table row that is too wide for the window and draws its wrapped copy as virtual lines above
-- the next visible line. Neovim gives virtual lines no number, sends clicks on them to that next line, and loses its
-- place when the cursor is on a hidden row, so render-markdown swaps the copy for the raw row there. This keeps every
-- row a real line instead: its raw text is hidden, which leaves it one line tall, and the copy is drawn on and around it.
local M = {}

-- What a wrapped copy was made from, by the copy's lines.
local sources = setmetatable({}, { __mode = 'k' })

---@param buf integer
local function decorator(buf)
  local ui = package.loaded['render-markdown.core.ui']
  return ui and ui.cache[buf]
end

-- The table border drawn with a row belongs to the row, but the row's text starts after it.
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

-- Where each rendered character of a cell is: the line of the row's text, and the column in it.
local function place_units(source, index)
  local Parser = require 'render-markdown.parser.table'
  local str = require 'render-markdown.lib.str'
  local cell, col, padding = source.row.cells[index], source.cols[index], source.padding
  local inner = col.width - 2 * padding
  local left = str.line_width(source.prefix) + 1
  for i = 1, index - 1 do
    left = left + source.cols[i].width + 1
  end
  local places, unit = {}, 1
  local fragments = Parser.wrap(cell.units, inner)
  for number, fragment in ipairs(fragments) do
    local extra = inner - str.line_width(fragment)
    local shift = col.alignment == Parser.Alignment.right and extra or col.alignment == Parser.Alignment.center and math.floor(extra / 2) or 0
    local x = left + padding + shift
    -- wrapping drops the spaces it breaks at: they stay at the end of the line before
    while number > 1 and cell.units[unit] and str.whitespace(cell.units[unit].text) do
      places[unit] = places[unit - 1]
      unit = unit + 1
    end
    for _ = 1, #Parser.units(fragment) do
      places[unit] = { line = number, x = x }
      x = x + cell.units[unit].width
      unit = unit + 1
    end
    places.last = { line = number, x = x }
  end
  return places, left
end

-- Where the wrapped copy shows the character at a byte column of the raw row.
local function place(source, col)
  local row = source.row
  local display = require 'render-markdown.lib.display'
  local Parser = require 'render-markdown.parser.table'
  source.places = source.places or {}
  for i, cell in ipairs(row.cells) do
    if col < row.pipes[i + 1].start_col then
      if not source.places[i] then
        source.places[i] = { place_units(source, i) }
      end
      local places, left = unpack(source.places[i])
      if col < row.pipes[i].end_col then
        return { line = 1, x = left - 1 }
      end
      local node = cell.node
      local text = vim.trim(node.text)
      local first = node.start_col + #node.text:match '^%s*'
      if col < first then
        return { line = 1, x = left }
      elseif col >= first + #text then
        return places.last
      end
      local before = display.line(source.context, {
        start_row = node.start_row,
        end_row = node.end_row,
        start_col = first,
        end_col = col,
        text = text:sub(1, col - first),
      })
      return places[#Parser.units(before) + 1] or places.last
    end
  end
  local widths = 0
  for _, col_width in ipairs(source.cols) do
    widths = widths + col_width.width + 1
  end
  return { line = 1, x = require('render-markdown.lib.str').line_width(source.prefix) + widths }
end

-- The byte column of the raw row that the wrapped copy shows nearest to a place.
local function column_at(source, line, x)
  local node = source.row.node
  local best, distance = node.start_col, math.huge
  local col = node.start_col
  for _, char in ipairs(vim.fn.split(node.text, [[\zs]])) do
    local at = place(source, col)
    local away = at.line == line and (x >= at.x and x - at.x or 1000 + at.x - x) or math.huge
    -- hidden characters share a place with the visible one after them
    if away <= distance then
      best, distance = col, away
    end
    col = col + #char
  end
  return best
end

-- Cuts a line in two at a column.
local function split(line, x)
  local str = require 'render-markdown.lib.str'
  local left, right, width = {}, {}, 0
  for _, chunk in ipairs(line) do
    local size = str.width(chunk[1])
    if width + size <= x then
      left[#left + 1] = chunk
    elseif width >= x then
      right[#right + 1] = chunk
    else
      local before = str.sub(chunk[1], 1, x - width)
      left[#left + 1] = { before, chunk[2] }
      right[#right + 1] = { chunk[1]:sub(#before + 1), chunk[2] }
    end
    width = width + size
  end
  return left, right
end

---@param mark { start_row: integer, replace: render.md.mark.Line[] }
---@param cursor? { col: integer, highlight: boolean, width: integer }
---@return integer[] ids, integer line the one of the copy's lines that is on the real line
local function draw(buf, ns, mark, cursor)
  local str = require 'render-markdown.lib.str'
  local lines, source, row = mark.replace, sources[mark.replace], mark.start_row
  local at = cursor and source and place(source, cursor.col) or { line = 1, x = 0 }
  local current = text_line(lines) + at.line - 1

  local function highlighted(line)
    if not (cursor and cursor.highlight) then
      return line
    end
    local result = {}
    for _, chunk in ipairs(line) do
      local groups = type(chunk[2]) == 'table' and vim.list_extend({}, chunk[2]) or { chunk[2] }
      result[#result + 1] = { chunk[1], vim.list_extend(groups, { 'CursorLine' }) }
    end
    result[#result + 1] = { str.pad(cursor.width - str.line_width(line)), 'CursorLine' }
    return result
  end
  local ids = {}
  local function add(opts)
    ids[#ids + 1] = vim.api.nvim_buf_set_extmark(buf, ns, row, 0, opts)
  end

  local raw = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1]
  add { end_col = #raw, conceal = '', priority = 10000 }
  local left, right = split(highlighted(lines[current]), at.x)
  if #left > 0 then
    -- inline, to push the cursor to its character
    add { virt_text = left, virt_text_pos = 'inline' }
  end
  -- an overlay, since inline text that reaches the edge of the window takes another line
  add { virt_text = right, virt_text_win_col = at.x }
  local above, below = {}, {}
  for i, line in ipairs(lines) do
    if i ~= current then
      table.insert(i < current and above or below, highlighted(line))
    end
  end
  if #above > 0 then
    add { virt_lines = above, virt_lines_above = true }
  end
  if #below > 0 then
    add { virt_lines = below }
  end
  return ids, current
end

---@class markdown.table.Row
---@field mark { start_row: integer, replace: render.md.mark.Line[] }
---@field ids integer[]
---@field line integer the one of the copy's lines that is on the real line
---@field key string what the drawing depends on, besides the mark

local function erase(self, ns, row)
  for _, id in ipairs(self.rows[row].ids) do
    vim.api.nvim_buf_del_extmark(self.buf, ns, id)
  end
  self.rows[row] = nil
end

-- The number column, as a 'statuscolumn' item. A row's number goes beside its first line, and the real line can be a
-- later one. Neovim makes the window it draws the current one.
function M.number()
  local win = vim.api.nvim_get_current_win()
  local self = decorator(vim.api.nvim_win_get_buf(win))
  local row = self and self.rows and self.rows[vim.v.lnum - 1]
  local first = row and text_line(row.mark.replace)
  local virtual = vim.v.virtnum < 0
  if not row or row.line == first then
    return virtual and '' or '%l '
  elseif not virtual or -vim.v.virtnum ~= first then
    return ''
  end
  -- like Neovim, the cursor line shows its own number when 'number' is set too
  local distance = math.abs(vim.v.lnum - vim.api.nvim_win_get_cursor(win)[1])
  local relative = vim.wo[win].relativenumber and not (distance == 0 and vim.wo[win].number)
  local highlight = distance == 0 and vim.wo[win].cursorline and '%#CursorLineNr#' or ''
  return highlight .. (relative and distance or vim.v.lnum) .. ' '
end

-- The window, row and column under the mouse, when the mouse is on a wrapped table row.
local function clicked()
  local mouse = vim.fn.getmousepos()
  if mouse.winid == 0 or mouse.winrow == 0 then
    return
  end
  local win = mouse.winid
  local self = decorator(vim.api.nvim_win_get_buf(win))
  local view = vim.api.nvim_win_call(win, vim.fn.winsaveview)
  local top = view.topline - 1
  local function height(from, to)
    return vim.api.nvim_win_text_height(win, { start_row = from, end_row = to, end_vcol = 0 }).all
  end
  local info = vim.fn.getwininfo(win)[1]
  local skipped = height(top, top) - view.topfill
  for number, row in pairs(self and self.rows or {}) do
    if number >= top and number < info.botline then
      local before = info.winbar + height(top, number) - skipped
      local line = row.line + mouse.winrow - before - 1
      if line >= 1 and line <= #row.mark.replace then
        local source = sources[row.mark.replace]
        local x = math.max(mouse.wincol - 1 - info.textoff, 0)
        return win, number, source and column_at(source, math.max(line - text_line(row.mark.replace) + 1, 1), x) or 0
      end
    end
  end
end

local target

function M.click()
  local win, row, col = unpack(target)
  vim.api.nvim_set_current_win(win)
  vim.api.nvim_win_set_cursor(win, { row + 1, col })
end

function M.setup()
  -- render-markdown lays out 10 lines around the window, sizes a table from the rows among them, and starts over when
  -- scrolling leaves them, which moves the text. A wide margin puts whole tables in, and starting over out of the way.
  local env = require 'render-markdown.lib.env'
  local range = env.range
  env.range = function(buf, win, margin)
    return range(buf, win, margin > 0 and 200 or 0)
  end

  local Table = require 'render-markdown.render.markdown.table'
  local wrapped_row = Table.wrapped_row
  Table.wrapped_row = function(self, row)
    local lines = wrapped_row(self, row)
    sources[lines] = {
      row = row,
      cols = self.data.cols,
      prefix = self.data.prefixes[row.node.start_row],
      padding = self.config.padding,
      context = self.context,
    }
    return lines
  end

  local Decorator = require 'render-markdown.lib.decorator'
  local display = Decorator.display
  Decorator.display = function(self, ns, hide)
    local win = vim.api.nvim_get_current_win()
    local shown = vim.api.nvim_win_get_buf(win) == self.buf
    local view = shown and vim.fn.winsaveview()
    local wrapped = {}
    for _, extmark in ipairs(self.marks) do
      local mark = extmark:get()
      if mark.replace then
        wrapped[mark.start_row] = mark
      end
    end
    display(self, ns, function(extmark)
      return wrapped[extmark:get().start_row] ~= nil or hide(extmark)
    end)

    local position = shown and vim.api.nvim_win_get_cursor(win) or { 0, 0 }
    self.rows = self.rows or {}
    for row, mark in pairs(wrapped) do
      local cursor
      if row == position[1] - 1 then
        local info = vim.fn.getwininfo(win)[1]
        cursor = { col = position[2], highlight = vim.wo[win].cursorline, width = info.width - info.textoff }
      end
      local key = vim.inspect(cursor)
      local drawn = self.rows[row]
      if not drawn or drawn.mark ~= mark or drawn.key ~= key then
        if drawn then
          erase(self, ns, row)
        end
        local ids, line = draw(self.buf, ns, mark, cursor)
        self.rows[row] = { mark = mark, ids = ids, line = line, key = key }
        if view and view.topline == row + 1 then
          -- Neovim shows lines above the window's first line only when told how many. Keep the ones that were there.
          local above = line - 1
          if drawn and not cursor then
            above = math.max(view.topfill + line - drawn.line, 0)
          end
          vim.fn.winrestview { topfill = above }
        end
      end
    end
  end

  -- render-markdown clears its whole namespace after this, and Neovim then hands the same ids out again.
  local clear = Decorator.clear
  Decorator.clear = function(self, ns)
    for row in pairs(self.rows or {}) do
      erase(self, ns, row)
    end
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

  local click = "<Cmd>lua require('markdown-table-rows').click()<CR>"
  local function on_row()
    target = { clicked() }
    return target[1] ~= nil
  end
  vim.keymap.set('n', '<LeftMouse>', function()
    -- Neovim takes the click too, since it ignores a drag that doesn't follow one
    return on_row() and '<LeftMouse>' .. click or '<LeftMouse>'
  end, { expr = true, desc = 'Click, including on wrapped markdown table rows' })
  vim.keymap.set('n', '<2-LeftMouse>', function()
    return on_row() and click .. 'viw' or '<2-LeftMouse>'
  end, { expr = true, desc = 'Select a word, including on wrapped markdown table rows' })
end

return M
