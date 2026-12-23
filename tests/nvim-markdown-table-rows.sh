#!/usr/bin/env bash
# Run from the repo root: tests/nvim-markdown-table-rows.sh
set -euo pipefail

test_root=$(mktemp -d "${TMPDIR:-/tmp}/nvim-markdown-table-rows.XXXXXX")
readonly test_root
trap 'rm -rf "$test_root"' EXIT

cat >"$test_root/table.md" <<'MD'
# Trip

| Day | Sleep in | Plan |
|---|---|---|
| Mon | Bogotá | Rest day |
| Tue | Bogotá | Salt Cathedral, about 1 hour each way without traffic. Hours and tickets not checked |
| Wed | Bogotá | Free day |
| Thu | **Open** | Fly to the farm in the morning, or stay another night and travel later |
| Fri | Landázuri | Farm |

Below the table.

The fare is $84.40 ($96.30 with a carry-on), and the flight back is $124.30.
MD

cat >"$test_root/last.md" <<'MD'
# Trip

| Day | Sleep in | Plan |
|---|---|---|
| Mon | Bogotá | Rest day |
| Tue | Bogotá | Salt Cathedral, about 1 hour each way without traffic. Hours and tickets not checked |
MD

cat >"$test_root/first.md" <<'MD'
| Day | Where we would sleep that night | What the plan is for the day, and what we still need to book |
|---|---|---|
| Mon | Bogotá | Rest day |

Below the table.
MD

# In an 80-column window the Mon row fits on one line raw and takes more when wrapped.
cat >"$test_root/edit.md" <<'MD'
# Flights

| Option | Leaves | Lands | Fare | Then drive |
|---|---|---|---|---|
| Sun, one airline by way of Bogotá | 6:25 AM | 10:15 AM | $353.70 with a carry-on bag | 3 hr |
| Mon, one airline by way of Bogotá | 6:25 AM | 10:15 AM | $381.10 | 3 hr |
| Tue, two airlines on separate tickets | 4:30 AM | 10:15 AM | $311.90 for both | 3 hr |
| Wed, one airline by way of Bogotá | 7:10 AM | 11:30 AM | $252.50 | 4 hr 33 min |

Below the table.
MD

cat >"$test_root/test.lua" <<'LUA'
local function fail(message)
  io.stderr:write('FAIL: ' .. message .. '\n')
  vim.cmd 'cquit 1'
end

local function screen()
  local rows = {}
  for r = 1, vim.o.lines - 1 do
    local cells = {}
    for c = 1, vim.o.columns do
      cells[c] = vim.fn.screenstring(r, c)
    end
    rows[r] = table.concat(cells)
  end
  return rows
end

local function row_of(text, rows)
  for r, row in ipairs(rows or screen()) do
    if row:find(text, 1, true) then
      return r
    end
  end
end

local test
local function pause(ms)
  vim.defer_fn(function()
    assert(coroutine.resume(test))
  end, ms)
  coroutine.yield()
end

local function click(text)
  vim.cmd 'redraw'
  local r = assert(row_of(text), text .. ' is not on screen')
  vim.api.nvim_input_mouse('left', 'press', '', 0, r - 1, 1)
  vim.api.nvim_input_mouse('left', 'release', '', 0, r - 1, 1)
  pause(100)
  return vim.fn.line '.'
end

local function number_of(text)
  vim.cmd 'redraw'
  local r = assert(row_of(text), text .. ' is not on screen')
  return tonumber(screen()[r]:match '^%s*(%d+) ')
end

local function run()
  -- the renderer needs the event loop, so wait for a wrapped row
  for _ = 1, 100 do
    vim.cmd 'redraw'
    if row_of 'tickets not checked' and row_of '┌' then
      break
    end
    pause(50)
  end
  vim.api.nvim_win_set_cursor(0, { 5, 0 })
  pause(300)
  vim.cmd 'redraw'

  for text, number in pairs { ['Tue '] = 1, ['Wed '] = 2, ['Thu '] = 3, ['Fri '] = 4 } do
    local shown = number_of(text)
    if shown ~= number then
      fail(('%srow shows number %s, not %d'):format(text, tostring(shown), number))
    end
  end

  for text, line in pairs { ['Tue '] = 6, ['Wed '] = 7, ['Thu '] = 8, ['Fri '] = 9 } do
    vim.api.nvim_win_set_cursor(0, { 5, 0 })
    pause(100)
    local got = click(text)
    if got ~= line then
      fail(('clicking the %srow went to line %d, not %d'):format(text, got, line))
    end
  end

  vim.api.nvim_win_set_cursor(0, { 5, 0 })
  pause(100)
  vim.cmd 'redraw'
  local places, raw = {}, nil
  vim.api.nvim_set_decoration_provider(vim.api.nvim_create_namespace 'frames', {
    on_end = function()
      places[#places + 1] = row_of 'Below the table.' or 0
      raw = raw or row_of '| Tue' or row_of '| Thu'
    end,
  })
  local before = row_of 'Below the table.'
  for _ = 1, 4 do
    vim.api.nvim_input 'j'
    pause(100)
  end
  if #places == 0 then
    fail 'moving the cursor drew nothing'
  end
  for _, place in ipairs(places) do
    if place ~= before then
      fail(('the text below the table went from row %d to row %d while the cursor moved through it'):format(before, place))
    end
  end

  vim.api.nvim_set_decoration_provider(vim.api.nvim_create_namespace 'frames', {})
  if raw then
    fail 'moving the cursor through the table in normal mode showed a raw row'
  end

  -- on the second line of a wrapped row: the cursor is on its character, and the number stays by the first line
  local text = vim.fn.getline(6)
  local col = text:find('tickets', 1, true) - 1
  local function check_cursor(how)
    vim.cmd 'redraw'
    local r, c = vim.fn.screenrow(), vim.fn.screencol()
    local under = {}
    for i = 0, 6 do
      under[#under + 1] = vim.fn.screenstring(r, c + i)
    end
    if table.concat(under) ~= 'tickets' then
      fail(('%s put the cursor on "%s", not "tickets"'):format(how, table.concat(under)))
    end
    if number_of 'Tue ' ~= 6 or screen()[r]:match '^%s*%d' then
      fail 'the number of a wrapped row under the cursor is not beside its first line'
    end
  end
  vim.api.nvim_win_set_cursor(0, { 6, col })
  pause(100)
  check_cursor 'moving'
  local mouse = { vim.fn.screenrow() - 1, vim.fn.screencol() - 1 }
  for _, from in ipairs { 5, 6 } do
    vim.api.nvim_win_set_cursor(0, { from, 0 })
    pause(vim.o.mousetime + 100)
    vim.api.nvim_input_mouse('left', 'press', '', 0, mouse[1], mouse[2])
    vim.api.nvim_input_mouse('left', 'release', '', 0, mouse[1], mouse[2])
    pause(100)
    if vim.fn.line '.' ~= 6 or vim.fn.col '.' ~= col + 1 then
      fail(('clicking a word in a wrapped row went to line %d, column %d'):format(vim.fn.line '.', vim.fn.col '.'))
    end
    check_cursor 'clicking'
  end

  for _, from in ipairs { 5, 6 } do
    vim.api.nvim_win_set_cursor(0, { from, 0 })
    pause(vim.o.mousetime + 100)
    vim.api.nvim_input_mouse('left', 'press', '', 0, mouse[1], mouse[2])
    pause(50)
    vim.api.nvim_input_mouse('left', 'drag', '', 0, mouse[1], mouse[2] + 3)
    pause(100)
    vim.api.nvim_input_mouse('left', 'release', '', 0, mouse[1], mouse[2] + 3)
    pause(100)
    local start = vim.fn.getpos 'v'
    if vim.fn.mode() ~= 'v' or start[2] ~= 6 or start[3] ~= col + 1 then
      fail(('dragging from a word in a wrapped row left mode %s, from line %d, column %d'):format(vim.fn.mode(), start[2], start[3]))
    end
    vim.api.nvim_input '<Esc>'
    pause(300)
  end

  vim.api.nvim_win_set_cursor(0, { 6, col })
  pause(vim.o.mousetime + 100)
  for _ = 1, 2 do
    vim.api.nvim_input_mouse('left', 'press', '', 0, mouse[1], mouse[2])
    vim.api.nvim_input_mouse('left', 'release', '', 0, mouse[1], mouse[2])
  end
  pause(200)
  local selected = table.concat(vim.fn.getregion(vim.fn.getpos 'v', vim.fn.getpos '.', { type = 'v' }), '\n')
  if vim.fn.mode() ~= 'v' or selected ~= 'tickets' then
    fail(('double-clicking a word in a wrapped row selected "%s" in mode %s'):format(selected, vim.fn.mode()))
  end
  vim.api.nvim_input '<Esc>'
  pause(300)

  -- another window on the file, with its cursor on another row
  vim.api.nvim_win_set_cursor(0, { 9, 0 })
  vim.cmd 'botright split'
  vim.api.nvim_win_set_cursor(0, { 6, col })
  pause(200)
  vim.cmd 'redraw'
  local numbers = 0
  for r = 1, vim.api.nvim_win_get_height(vim.fn.win_getid(1)) do
    if screen()[r]:match '^%s*3 │' then
      numbers = numbers + 1
    end
  end
  vim.cmd 'close'
  pause(200)
  if numbers ~= 1 then
    fail(('another window shows the number of a wrapped row %d times'):format(numbers))
  end

  for _, mode in ipairs { 'v', 'i' } do
    vim.api.nvim_input(mode)
    pause(300)
    vim.cmd 'redraw'
    if not row_of '| Tue' or not row_of '| Thu' then
      fail(('mode %s does not show the raw rows'):format(mode))
    end
    vim.api.nvim_input '<Esc>'
    pause(300)
    vim.cmd 'redraw'
    if row_of '| Tue' or row_of '| Thu' then
      fail(('leaving mode %s left raw rows'):format(mode))
    end
  end

  vim.cmd.edit(vim.fn.expand '%:h' .. '/first.md')
  pause(500)
  vim.cmd 'redraw'
  before = row_of 'Below the table.'
  local last = vim.fn.getline(1):find 'book' - 1
  for _, place in ipairs { { 1, 0 }, { 1, last }, { 3, 0 }, { 1, last }, { 5, 0 } } do
    vim.api.nvim_win_set_cursor(0, place)
    pause(100)
    vim.cmd 'redraw'
    if row_of 'Below the table.' ~= before or row_of '┌' ~= 1 or row_of 'Day' ~= 2 then
      fail(('with the table first in the file and the cursor at line %d, column %d, its top is cut off'):format(place[1], place[2]))
    end
  end

  vim.cmd.edit(vim.fn.expand '%:h' .. '/edit.md')
  pause(500)
  vim.api.nvim_win_set_cursor(0, { 6, 0 })
  pause(200)
  for _, keys in ipairs { 'x', 'u', 'o# A<CR># B<CR># C<CR># D<CR># E<Esc>' } do
    vim.api.nvim_input(keys)
    pause(300)
  end
  local ns = vim.api.nvim_get_namespaces()['render-markdown.nvim']
  for _, extmark in ipairs(require('render-markdown.core.ui').get(vim.api.nvim_get_current_buf()):get()) do
    if extmark.id and #vim.api.nvim_buf_get_extmark_by_id(0, ns, extmark.id, {}) == 0 then
      fail(('adding lines removed the rendering of line %d'):format(extmark:get().start_row + 1))
    end
  end
  vim.cmd 'silent undo | set nomodified'

  vim.cmd.edit(vim.fn.expand '%:h' .. '/last.md')
  pause(500)
  local shown = number_of 'Tue '
  if shown ~= 5 then
    fail(('the last row of the file shows number %s, not 5'):format(tostring(shown)))
  end
  for text, line in pairs { ['Tue '] = 6, ['Trip'] = 1, ['Mon '] = 5 } do
    vim.api.nvim_win_set_cursor(0, { 4, 0 })
    pause(100)
    local got = click(text)
    if got ~= line then
      fail(('with the table last in the file, clicking %swent to line %d, not %d'):format(text, got, line))
    end
  end

  vim.api.nvim_win_set_cursor(0, { 6, 0 })
  pause(100)
  vim.cmd 'new'
  pause(300)
  shown = number_of 'Tue '
  if shown ~= 6 then
    fail(('in a window without focus, the cursor row shows number %s, not 6'):format(tostring(shown)))
  end

  if Snacks.image.config.math.enabled then
    fail 'two dollar amounts on one line are rendered as a formula'
  end
  local snacks, terminal = require 'snacks', require 'snacks.image.terminal'
  snacks.setup = function() end
  terminal.size = function()
    return { cell_width = 0, cell_height = 0, scale = 1 }
  end
  local spec = require 'plugins.snacks'
  if spec.config then
    spec.config(nil, spec.opts)
  end
  local size = terminal.size()
  if not (size.cell_width > 0 and size.cell_height > 0) then
    fail 'images are sized by a cell of 0 pixels'
  end

  print 'PASS: wrapped markdown table rows have numbers, take clicks, hold still, and stay rendered under the cursor; dollar amounts stay text'
  vim.cmd 'qa!'
end

vim.o.columns, vim.o.lines = 80, 40
test = coroutine.create(function()
  local ok, err = pcall(run)
  if not ok then
    fail(err)
  end
end)
vim.schedule(function()
  assert(coroutine.resume(test))
end)
vim.defer_fn(function()
  fail 'timed out'
end, 20000)
LUA

env -u HC_TERMINAL_ID XDG_CONFIG_HOME="$PWD/home/.config" XDG_STATE_HOME="$test_root/state" XDG_CACHE_HOME="$test_root/cache" \
  nvim --headless "$test_root/table.md" -c "luafile $test_root/test.lua"
