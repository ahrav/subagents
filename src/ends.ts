import { type Stop, isStricter } from "./stops.ts";

/** An end as it holds a text back. `id` and `name` are those of the child that met it. */
export interface Standing extends Stop {
  id: string;
  name: string;
  /** True while the child is working on the brief. */
  atWork: boolean;
  /** The texts of the end whose words these are. Of a text that a stricter end of the same child closes, that is another end than its own. */
  from: string[];
}

/** What a sender said of one end: its child, its provider, and its texts. An answer of an earlier version has no texts and is about each end of that child and provider. */
export interface Answered {
  id: string;
  by: string;
  of?: string[];
}

interface End extends Stop {
  id: string;
  name: string;
  atWork: boolean;
  /** True once its sender has said what it was. No other end that nobody can name closes it again. */
  said?: boolean;
}

/** What an end holds: its texts, or under an empty one the record of its child alone. */
const heldBy = (of: readonly string[]): readonly string[] => (of.length ? of : [""]);

/** The texts of an end that are in `of`, and the end split by them. So a word on some texts of a record leaves the others as they are. */
export function saidOf(stops: readonly Stop[], { by, of = [] }: Answered, kind: Stop["kind"]): Stop[] {
  const keys = new Set(heldBy(of));
  return stops.flatMap((stop) => {
    if (stop.by !== by || stop.kind !== "unknown") return [stop];
    const parts = [true, false].map((hit) => ({ hit, texts: heldBy(stop.of).filter((text) => keys.has(text) === hit) }));
    return parts.filter(({ texts }) => texts.length).map(({ hit, texts }) => ({ ...stop, ...(hit ? { kind } : {}), of: texts.filter(Boolean) }));
  });
}

/**
 * The ends on record, by child, provider and text. Two forks can each have a pass of one child, and each record then has an end of its own. So an answer and a sender's word end
 * what they name alone. While such an end is open, the strictest of a child and provider closes the texts of the others too.
 */
export class Ends {
  private readonly ends = new Map<string, Map<string, End>>();

  /** Takes the stops of one record. Records come in their order, so a later one counts ahead of an earlier one, save that the stricter kind stands. */
  take({ id, name }: { id: string; name: string }, stops: readonly Stop[], atWork = false): void {
    // A record can have an answered end and an open one of the same child, and the answer comes first.
    for (const stop of [...stops].sort((a, b) => Number(b.kind === "over") - Number(a.kind === "over"))) {
      const key = `${id} ${stop.by}`;
      const texts = this.ends.get(key) ?? new Map<string, End>();
      this.ends.set(key, texts);
      const end: End = { ...stop, id, name, atWork };
      const kept = new Map<End, End>();
      // A whole answer also ends what held the record of the child alone.
      for (const text of stop.kind === "over" ? [...stop.of, ""] : heldBy(stop.of)) {
        const before = texts.get(text);
        if (before && (stop.kind === "over" ? before.kind === "harm" : isStricter(before.kind, stop.kind))) {
          kept.set(before, kept.get(before) ?? { ...before, atWork });
          texts.set(text, kept.get(before)!);
          continue;
        }
        if (before?.said && before.kind === stop.kind) end.said = true;
        texts.set(text, end);
      }
    }
  }

  /** Gives an end that nobody could name the kind that its sender says. */
  say({ id, by, of }: Answered, kind: Stop["kind"]): void {
    const texts = this.ends.get(`${id} ${by}`);
    const keys = of && new Set(heldBy(of));
    const said = new Map<End, End>();
    for (const [text, end] of texts ?? []) {
      if (end.kind !== "unknown" || (keys && !keys.has(text))) continue;
      said.set(end, said.get(end) ?? { ...end, kind, said: true });
      texts!.set(text, said.get(end)!);
    }
  }

  private of(key: string): Array<[End, string[]]> {
    const by = new Map<End, string[]>();
    for (const [text, end] of this.ends.get(key) ?? []) by.set(end, [...(by.get(end) ?? []), ...(text ? [text] : [])]);
    return [...by];
  }

  /** The ends of one child, each with its own kind. */
  own(id: string): Stop[] {
    return [...this.ends.keys()].filter((key) => key.startsWith(`${id} `)).flatMap((key) => this.of(key).map(([{ id: _id, name: _name, atWork: _atWork, said: _said, ...stop }, of]) => ({ ...stop, of })));
  }

  /** Each end as it holds its texts. */
  all(): Standing[] {
    return [...this.ends.keys()].flatMap((key) => {
      const ends = this.of(key);
      const [strict, from = []] = ends.reduce<[End?, string[]?]>((one, two) => (two[0].kind !== "over" && (!one[0] || isStricter(two[0].kind, one[0].kind)) ? two : one), []);
      return ends.map(([end, of]): Standing => {
        const raised = strict !== undefined && end.kind !== "over" && isStricter(strict.kind, end.kind) && !(end.said && strict.kind === "unknown");
        const { said: _said, ...shown } = raised ? { ...strict, atWork: end.atWork } : end;
        return { ...shown, of, from: raised ? from : of };
      });
    });
  }
}
