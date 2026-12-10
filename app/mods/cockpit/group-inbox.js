// A project group's inbox: the Inbox view on that group's rows alone (the hub's `inbox` view with `source: <group id>`).
// The group comes from shared state, written by the sidebar entry that was picked (groups.js SELECTED), and is read
// again as the copy draws and ticks, so picking another group's space switches this one screen to it.

import { shared } from "herdr";
import Inbox from "./inbox.js";
import { SELECTED } from "./groups.js";

export default class GroupInbox extends Inbox {
  init(props, cx) {
    this.source = null;
    super.init(props, cx);
    this.follow(cx);
  }

  /** Subscribes to the group the sidebar picked; a different group starts from nothing, as a fresh view would. */
  follow(cx) {
    const picked = shared(SELECTED("inbox"));
    const id = typeof picked?.id === "string" && picked.id ? picked.id : null;
    if (picked?.name && picked.name !== this.sourceName && id === this.source) this.sourceName = picked.name;
    if (id === this.source) return;
    this.source = id;
    this.sourceName = picked?.name ?? null;
    this.model = null;
    this.looked = null;
    this.sel = null;
    this.picked.clear();
    this.seenNow.clear();
    this.details.clear();
    this.outcomes.clear();
    this.filter = "";
    this.search.set_value("");
    if (id) this.subscribe(cx);
    else this.sub?.stop();
  }

  /** The base view follows no group of its own: with none picked yet there is nothing to subscribe to. */
  subscribe(cx) {
    if (this.source) super.subscribe(cx);
  }

  tick(cx, now) {
    this.follow(cx);
    super.tick(cx, now);
  }

  command(c, cx, key = null) {
    this.follow(cx);
    // The screen is named group-inbox; the Inbox's own commands know it as inbox.
    super.command(c === "show:group-inbox" ? "show:inbox" : c, cx, key);
  }

  render(cx) {
    this.follow(cx);
    return super.render(cx);
  }
}
