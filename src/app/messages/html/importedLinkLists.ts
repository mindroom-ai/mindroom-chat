import { Element } from 'html-react-parser';
import { isTag, isText, type ChildNode } from 'domhandler';
import { isBlank } from '../agent-run/replyDomNodes';

/** A legacy bridge sometimes wrote each bullet as a paragraph containing just "- " and a link. */
const bulletLink = (node: ChildNode): Element | undefined => {
  if (!isTag(node) || node.name !== 'p' || Object.keys(node.attribs).length) return undefined;
  const [prefix, link, ...after] = node.children;
  return prefix &&
    isText(prefix) &&
    /^-\s+$/.test(prefix.data) &&
    link &&
    isTag(link) &&
    link.name === 'a' &&
    link.attribs.href?.trim() &&
    after.every(isBlank)
    ? link
    : undefined;
};

/** Group only adjacent, unambiguous top-level bullets; callers clone/relink before rendering. */
export const importedLinkLists = (nodes: readonly ChildNode[]): readonly ChildNode[] => {
  const result: ChildNode[] = [];
  let list: Element | undefined;
  for (const node of nodes) {
    const link = bulletLink(node);
    if (link) {
      if (!list) {
        list = new Element('ul', {}, []);
        result.push(list);
      }
      list.children.push(new Element('li', {}, [link]));
    } else {
      if (!isBlank(node)) list = undefined;
      result.push(node);
    }
  }
  return result;
};
