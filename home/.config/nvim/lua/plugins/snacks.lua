return {
  'folke/snacks.nvim',
  lazy = false,
  priority = 900,
  ---@type snacks.Config
  opts = {
    image = {
      -- Two dollar amounts on one line count as a formula: "$84.40 or $96.30".
      math = { enabled = false },
    },
  },
  config = function(_, opts)
    require('snacks').setup(opts)
    -- herdr-core gives programs a terminal of 0 by 0 pixels, which makes every image 40 rows tall. Use the cell size
    -- snacks assumes when it can't ask. https://github.com/herdrdev/herdr-core/issues/538
    local terminal = require 'snacks.image.terminal'
    local measure = terminal.size
    terminal.size = function()
      local size = measure()
      if size.cell_width == 0 or size.cell_height == 0 then
        size.cell_width, size.cell_height, size.scale = 9, 18, 9 / 8
      end
      return size
    end
  end,
  keys = {
    { '<leader>si', function() Snacks.image.hover() end, desc = '[S]nacks [I]mage hover' },
  },
}
