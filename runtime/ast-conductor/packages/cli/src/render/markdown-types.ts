/** Styled-line model shared by the Markdown parser, the Ink component and tests. */

export type MarkdownStyle =
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'inlineCode'
  | 'codeBlock'
  | 'codeKeyword'
  | 'codeString'
  | 'codeNumber'
  | 'codeComment'
  | 'quote'
  | 'listBullet'
  | 'tableBorder'
  | 'tableHeader'
  | 'link'

export interface MarkdownSpan {
  readonly text: string
  readonly styles: readonly MarkdownStyle[]
}

export interface MarkdownLine {
  readonly spans: readonly MarkdownSpan[]
}

export const EMPTY_MARKDOWN_LINE: MarkdownLine = { spans: [] }
