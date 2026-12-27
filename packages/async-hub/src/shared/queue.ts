export interface Link<T> {
  readonly value: T;
  previous?: Link<T>;
  next?: Link<T>;
}

/** 持有节点的调用方可以常数时间撤单，包括队首以外的条目。 */
export class Queue<T> {
  first?: Link<T>;
  private last?: Link<T>;

  append(value: T): Link<T> {
    const link: Link<T> = { value, previous: this.last };
    if (this.last !== undefined) this.last.next = link;
    else this.first = link;
    this.last = link;
    return link;
  }

  remove(link: Link<T>): void {
    if (link.previous !== undefined) link.previous.next = link.next;
    else this.first = link.next;
    if (link.next !== undefined) link.next.previous = link.previous;
    else this.last = link.previous;
    link.previous = undefined;
    link.next = undefined;
  }
}
