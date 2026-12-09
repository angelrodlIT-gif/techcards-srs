// Both resources use the same request-start clock. A null value is affirmative
// deletion evidence. Collection membership is tracked separately by the view.
class EntityRecords {
  #entries = new Map();

  get(id) {
    return this.#entries.get(id);
  }

  apply(id, value, started, kind) {
    const previous = this.get(id);
    if (previous && previous.started > started) return previous;
    const record = { value, started, kind };
    this.#entries.set(id, record);
    return record;
  }
}

export function createReconciliation() {
  let clock = 0;
  return {
    start: () => ++clock,
    cards: new EntityRecords(),
    errors: new EntityRecords(),
  };
}
