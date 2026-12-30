import { parseInlineMDWithRules } from '../rich-text/markdown/inline/parser';
import {
  BoldRule,
  EscapeRule,
  ItalicRule1,
  ItalicRule2,
  LinkRule,
  StrikeRule,
} from '../rich-text/markdown/inline/rules';
import { sanitizeText } from '../rich-text/sanitize';

const PROMPT_INLINE_RULES = [BoldRule, ItalicRule1, ItalicRule2, StrikeRule, LinkRule, EscapeRule];

export const triggerWakePromptHtml = (text: string): string =>
  parseInlineMDWithRules(sanitizeText(text), PROMPT_INLINE_RULES);
