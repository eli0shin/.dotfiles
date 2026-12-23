return {
  'MeanderingProgrammer/render-markdown.nvim',
  event = 'BufReadPre *.md',
  dependencies = { 'nvim-treesitter/nvim-treesitter', 'echasnovski/mini.icons' },
  ---@module 'render-markdown'
  ---@type render.md.UserConfig
  opts = {
    latex = { enabled = false },
    -- Heading and code block icons already render inline; skip the gutter copies.
    sign = { enabled = false },
    -- Keep the cursor line rendered in normal mode. Insert and visual mode still show the whole file raw.
    anti_conceal = { enabled = false },
    -- Lines that are hidden by default, which would leave the cursor nowhere to show.
    code = { border = 'thin' },
    heading = { show_underline = true },
  },
  config = function(_, opts)
    require('render-markdown').setup(opts)
    require('markdown-table-rows').setup()
  end,
  keys = {
    { '<leader>m', group = '[M]arkdown' },
    { '<leader>mt', '<cmd>RenderMarkdown toggle<cr>', desc = '[T]oggle' },
  },
}
