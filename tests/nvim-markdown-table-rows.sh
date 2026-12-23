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
    local r = assert(row_of(text), text .. ' is not on screen')
    local shown = screen()[r]:match '^%s*(%d+) '
    if tonumber(shown) ~= number then
      fail(('%srow shows number %s, not %d'):format(text, tostring(shown), number))
    end
  end

  for text, line in pairs { ['Tue '] = 6, ['Wed '] = 7, ['Thu '] = 8, ['Fri '] = 9 } do
    vim.api.nvim_win_set_cursor(0, { 5, 0 })
    pause(100)
    vim.cmd 'redraw'
    local r = row_of(text)
    vim.api.nvim_input_mouse('left', 'press', '', 0, r - 1, 1)
    vim.api.nvim_input_mouse('left', 'release', '', 0, r - 1, 1)
    pause(100)
    if vim.fn.line '.' ~= line then
      fail(('clicking the %srow went to line %d, not %d'):format(text, vim.fn.line '.', line))
    end
  end

  vim.api.nvim_win_set_cursor(0, { 5, 0 })
  pause(100)
  vim.cmd 'redraw'
  local places = {}
  vim.api.nvim_set_decoration_provider(vim.api.nvim_create_namespace 'frames', {
    on_end = function()
      places[#places + 1] = row_of 'Below the table.' or 0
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

  if Snacks.image.config.math.enabled then
    fail 'two dollar amounts on one line are rendered as a formula'
  end
  local size = Snacks.image.terminal.size()
  if not (size.cell_width > 0 and size.cell_height > 0) then
    fail 'images are sized by a cell of 0 pixels'
  end

  print 'PASS: wrapped markdown table rows have numbers, take clicks, and hold still; dollar amounts stay text'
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
