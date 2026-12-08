import { h, replace } from './dom.js';
import { icon } from './icons.js';
import { num, t } from './i18n.js';

const SHOWN = 300;
const LIST_GAP = 4;
const LIST_MARGIN = 8;
const LIST_MAX = 260;

/** A suggestion, with an optional note shown after it, such as a display name. */
export type ComboOption = string | { readonly value: string; readonly note?: string };

/** A row of the list that runs something instead of filling in the input. */
export interface ComboAction {
  readonly label: string;
  readonly title?: string;
  /** Shown with a spinner and cannot run, while what it started is under way. */
  readonly busy?: boolean;
  readonly run: () => void;
}

export interface ComboOptions {
  /** Below the suggestions, or alone while there are none. */
  readonly action?: ComboAction;
  /** Every typed word must match, as a whole or with its letters in order; better matches first. */
  readonly fuzzy?: boolean;
  /** A click in the input opens the list, as it does a select. */
  readonly openOnClick?: boolean;
  /** Elements below the input that an open list should not cover when opening downward. */
  readonly below?: readonly HTMLElement[];
  /** What the list says while it has no suggestions and no action, such as that they load. */
  readonly empty?: string | (() => string);
  /** Says that typed text matching no suggestion is used as it is. */
  readonly freeText?: boolean;
  /** Runs after a suggestion is chosen from the list. */
  readonly onPick?: (value: string) => void;
  /** A button in the input that empties it, with this title, while it holds text. */
  readonly clear?: string;
}

export interface Combo {
  readonly element: HTMLElement;
  /** Replaces the suggestions and the action; an open list shows them at once. */
  update(choices: readonly ComboOption[], action?: ComboAction): void;
}

const BOUNDARY = /[\s@._:/\\-]/;

/**
 * How well `query` matches `text`, 0 when it does not: each word must appear whole, best at the
 * start of `text` or of a part of it, or else with its letters in order and as few gaps as can be.
 */
export function fuzzyScore(query: string, text: string): number {
  const haystack = text.toLowerCase();
  let total = 0;
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = haystack.indexOf(word);
    if (at >= 0) {
      total += at === 0 ? 4 : BOUNDARY.test(haystack[at - 1]!) ? 3 : 2;
      continue;
    }
    let from = 0;
    let gaps = 0;
    for (const letter of word) {
      const next = haystack.indexOf(letter, from);
      if (next < 0) return 0;
      if (from > 0 && next > from) gaps++;
      from = next + 1;
    }
    total += 1 / (1 + gaps);
  }
  return total;
}

/**
 * A text input with a list of suggestions below it. Choosing a suggestion sets the input and
 * fires its `input` event. Typing filters by value and note.
 */
export function combo(
  input: HTMLInputElement,
  choices: readonly ComboOption[],
  settings: ComboOptions = {},
): Combo {
  const wrap = h('div', { class: 'combo' }, input);
  let options: { value: string; note?: string | undefined }[] = [];
  let values: string[] = [];
  let action = settings.action;
  const list = h('ul', { class: 'combo-list', role: 'listbox', hidden: true });
  let items: typeof options = [];
  let active = -1;
  let picking = false;
  let wired = false;
  /** Whether the open list is narrowed to the typed text. */
  let filtered = false;

  /** The rows a key can reach: the shown suggestions, then the action. */
  const reachable = () => Math.min(items.length, SHOWN) + (action ? 1 : 0);
  const mark = () =>
    list.querySelectorAll('li[data-row]').forEach((li, i) => {
      li.classList.toggle('on', i === active);
      li.setAttribute('aria-selected', String(i === active));
      if (i === active) li.scrollIntoView({ block: 'nearest' });
    });
  /**
   * The list is fixed to the window under the field, as a dialog clips what passes its edges;
   * it opens upward when there is more room above, and a list wider than the field stays in the
   * window.
   */
  const place = () => {
    if (list.hidden) return;
    const box = wrap.getBoundingClientRect();
    const lower = (settings.below ?? []).reduce(
      (end, el) => (el.hidden ? end : Math.max(end, el.getBoundingClientRect().bottom)),
      box.bottom,
    );
    const below = innerHeight - lower - LIST_GAP - LIST_MARGIN;
    const above = box.top - LIST_GAP - LIST_MARGIN;
    const up = below < Math.min(LIST_MAX, list.scrollHeight) && above > below;
    list.style.setProperty('--combo-width', `${box.width}px`);
    list.style.maxHeight = `${Math.max(0, Math.min(LIST_MAX, up ? above : below))}px`;
    list.style.top = up ? '' : `${lower + LIST_GAP}px`;
    list.style.bottom = up ? `${innerHeight - box.top + LIST_GAP}px` : '';
    const right = innerWidth - list.offsetWidth - LIST_MARGIN;
    list.style.left = `${Math.max(LIST_MARGIN, Math.min(box.left, right))}px`;
  };
  const close = () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    removeEventListener('resize', place);
    document.removeEventListener('scroll', place, true);
  };
  const pick = (value: string) => {
    picking = true;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    picking = false;
    close();
    settings.onPick?.(value);
  };
  const runAction = () => {
    if (action && !action.busy) action.run();
  };
  const filter = (all: boolean) => {
    const query = input.value.trim();
    if (all || !query || values.includes(input.value)) return [...options];
    if (!settings.fuzzy) {
      const lower = query.toLowerCase();
      return options.filter((o) => `${o.value}\n${o.note ?? ''}`.toLowerCase().includes(lower));
    }
    return options
      .map((o, i) => ({ o, i, score: fuzzyScore(query, `${o.value}\n${o.note ?? ''}`) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map((s) => s.o);
  };
  const render = () => {
    const shown = items.slice(0, SHOWN);
    replace(
      list,
      shown.map(({ value, note }) =>
        h(
          'li',
          {
            role: 'option',
            'data-row': '',
            // Keeps the focus in the input, so blur does not close the list first.
            onmousedown: (e: Event) => {
              e.preventDefault();
              pick(value);
            },
          },
          value,
          note && h('span', { class: 'combo-note' }, note),
        ),
      ),
      items.length > SHOWN &&
        h('li', { class: 'note' }, t('shell.combo.more', { n: num(items.length - SHOWN) })),
      !items.length &&
        options.length > 0 &&
        h(
          'li',
          { class: 'note' },
          t(settings.freeText === false ? 'shell.combo.noMatch' : 'shell.combo.noMatchFree'),
        ),
      !options.length &&
        !action &&
        settings.empty &&
        h(
          'li',
          { class: 'note' },
          typeof settings.empty === 'function' ? settings.empty() : settings.empty,
        ),
      action &&
        h(
          'li',
          {
            role: 'option',
            'data-row': '',
            class: `combo-action${action.busy ? ' busy' : ''}${options.length ? ' after' : ''}`,
            'aria-disabled': String(!!action.busy),
            title: action.title ?? '',
            onmousedown: (e: Event) => {
              e.preventDefault();
              runAction();
            },
          },
          action.busy && h('span', { class: 'spinner' }),
          action.label,
        ),
    );
    mark();
  };
  const open = (all: boolean) => {
    filtered = !all;
    items = filter(all);
    active = items.findIndex((o) => o.value === input.value);
    render();
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    place();
  };

  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'combo-toggle',
      tabindex: '-1',
      'aria-label': t('shell.combo.show'),
      title: settings.freeText === false ? t('shell.combo.showChoices') : t('shell.combo.showFree'),
      onmousedown: (e: Event) => {
        e.preventDefault();
        if (input.disabled) return;
        if (list.hidden) {
          input.focus();
          open(true);
        } else close();
      },
    },
    '▾',
  );

  /** The list and its keys come with the first suggestion or action. */
  const wire = () => {
    if (wired) return;
    wired = true;
    wrap.classList.add('has-list');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.addEventListener('input', () => {
      if (!picking) open(false);
    });
    input.addEventListener('blur', close);
    if (settings.openOnClick) {
      const openList = () => {
        if (list.hidden && !input.disabled) open(true);
      };
      input.addEventListener('mousedown', openList);
      input.addEventListener('click', openList);
    }
    input.addEventListener('keydown', (e) => {
      const rows = reachable();
      const shown = Math.min(items.length, SHOWN);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.hidden) return open(true);
        if (!rows) return;
        active = e.key === 'ArrowDown' ? (active + 1) % rows : (active - 1 + rows) % rows;
        mark();
      } else if (e.key === 'Enter' && !list.hidden && active >= 0 && active < rows) {
        e.preventDefault();
        if (active < shown) pick(items[active]!.value);
        else runAction();
      } else if (e.key === 'Escape' && !list.hidden) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    });
    wrap.append(toggle, list);
  };

  if (settings.clear) {
    const clear = h(
      'button',
      {
        type: 'button',
        class: 'combo-clear',
        tabindex: '-1',
        'aria-label': settings.clear,
        title: settings.clear,
        onmousedown: (e: Event) => {
          e.preventDefault();
          if (input.disabled) return;
          picking = true;
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          picking = false;
          close();
          input.focus();
        },
      },
      icon('x'),
    );
    const shown = () => (clear.hidden = !input.value);
    input.addEventListener('input', shown);
    shown();
    wrap.classList.add('clearable');
    wrap.append(clear);
  }

  let signature: string | undefined;
  const update = (next: readonly ComboOption[], nextAction?: ComboAction) => {
    action = nextAction;
    // Refreshes come with every keystroke; an open list is redrawn only when it changes.
    const now = JSON.stringify([next, nextAction?.label, nextAction?.busy, nextAction?.title]);
    if (now === signature) return;
    signature = now;
    options = next.map((c) => (typeof c === 'string' ? { value: c } : c));
    values = options.map((o) => o.value);
    if (options.length || action || settings.empty) wire();
    if (!list.hidden) {
      const keep = active;
      items = filter(!filtered);
      active = Math.min(keep, reachable() - 1);
      render();
      place();
    }
  };
  update(choices, action);
  return { element: wrap, update };
}
