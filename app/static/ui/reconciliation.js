// Both resources use the same request-start clock. A null value is affirmative
// deletion evidence. Collection membership is tracked separately by the view.
//
// A confirmed mutation also records the clock at settlement. A snapshot that
// started at or before that moment cannot veto the write: the read may have a
// later request start and still show the pre-commit row, and a mutation
// response still in flight can show the row that a deletion already removed.
// A newer null result stays deletion evidence.
class EntityRecords {
  #entries = new Map();
  #issued;

  constructor(issued) {
    this.#issued = issued;
  }

  get(id) {
    return this.#entries.get(id);
  }

  apply(id, value, started, kind) {
    const previous = this.get(id);
    if (previous) {
      const settledWrite = previous.kind === "mutation" && started <= previous.confirmed;
      const newerDeletion = value === null && started > previous.started;
      if (settledWrite && !newerDeletion) return previous;
      const liveRead = previous.kind !== "mutation" && previous.value !== null;
      if (previous.started > started && !(kind === "mutation" && liveRead)) return previous;
    }
    const record = {
      value,
      started,
      kind,
      confirmed: kind === "mutation" ? this.#issued() : started,
    };
    this.#entries.set(id, record);
    return record;
  }
}

export function createReconciliation() {
  let clock = 0;
  const issued = () => clock;
  return {
    start: () => ++clock,
    issued,
    cards: new EntityRecords(issued),
    errors: new EntityRecords(issued),
  };
}
