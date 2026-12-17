// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import parse from "html-react-parser";
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  ThreadEvent,
  type IContent,
} from "matrix-js-sdk";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientConfigProvider } from "../config/useClientConfig";
import { closeClient } from "../matrix/client/closeClient";
import {
  getRetainedThreadSummaryReply,
  keepUnopenedThreadEditsShown,
} from "../matrix/client/unopenedThreadEdits";
import { MatrixClientProvider } from "../matrix/hooks/useMatrixClient";
import { getMatrixToRoomEvent } from "../matrix/matrix-to";
import { registerTrustClient } from "../matrix/protocol/agentTrustStore";
import {
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
  makeMentionCustomProps,
  renderMatrixMention,
} from "../messages/html/react-custom-html-parser";
import { getLiveReplyStore } from "../messages/live/liveReplyStore";
import type { RegisteredPlugin } from "../plugins/registry";
import { CheckedMessageLink } from "../rich-text/CheckedMessageLink";
import { getHomeRoomPath, withSearchParam } from "../routes/pathUtils";
import { HOVER_CARD_DELAY_MS, MessageLinkCards } from "./MessageLinkCards";
import { useRoomEscapeReadReceipts } from "./useRoomEscapeReadReceipts";

const mocks = vi.hoisted(() => ({
  follow: vi.fn(),
  markMainTimelineAsRead: vi.fn(),
  markThreadAsRead: vi.fn(),
  renderPlugin: vi.fn(() => "Active plugin control"),
}));
vi.mock("../notifications/readReceipts", () => ({
  markMainTimelineAsRead: mocks.markMainTimelineAsRead,
  markThreadAsRead: mocks.markThreadAsRead,
}));
vi.mock("../plugins/registry", async (original) => ({
  ...(await original<object>()),
  registeredPlugins: [
    {
      id: "example",
      tag: "example@1",
      defaultEnabled: true,
      messageLinks: [],
      messageBodyFormatters: [],
      messageRenderers: [
        {
          match: (event: { content: IContent }) => event.content["test.plugin"],
          Component: mocks.renderPlugin,
        },
      ],
    },
  ],
}));

const SOURCE = "!source:example.org";
const TARGET = "!target:example.org";
const ME = "@reader:example.org";
const AGENT = "@mindroom_scout:example.org";
const ROOT = "$root";
const SECOND = "$second";
const liveFrame = {
  sid: "1761858000123-0a1b2c3d",
  seq: 1,
  snapshot: {
    reasoning: "",
    tools: [],
    status: "streaming" as const,
    activity: "",
    segments: [],
  },
};
const href = (root = ROOT, room = TARGET) => getMatrixToRoomEvent(room, root);
const event = (
  id: string,
  body: string,
  options: {
    root?: string;
    room?: string;
    ts?: number;
    type?: string;
    content?: IContent;
    sender?: string;
  } = {},
) =>
  new MatrixEvent({
    event_id: id,
    room_id: options.room ?? TARGET,
    sender: options.sender ?? AGENT,
    type: options.type ?? "m.room.message",
    origin_server_ts: options.ts ?? 10,
    content: {
      msgtype: "m.text",
      body,
      ...(options.root && {
        "m.relates_to": { rel_type: "m.thread", event_id: options.root },
      }),
      ...options.content,
    },
  });
const title = (body: string, root = ROOT, room = TARGET, ts = 50) =>
  event(`$title-${root}-${ts}`, body, {
    root,
    room,
    ts,
    content: {
      msgtype: "m.notice",
      "io.mindroom.thread_summary": { version: 1, summary: body },
    },
  });
const edit = (original: MatrixEvent, content: IContent, ts = 100) =>
  original.makeReplaced(
    event(`$edit-${ts}`, "* edit", {
      ts,
      content: {
        "m.relates_to": { rel_type: "m.replace", event_id: original.getId() },
        "m.new_content": { msgtype: "m.text", ...content },
      },
    }),
  );

const plugin = {
  id: "links",
  tag: "links@1",
  defaultEnabled: true,
  messageLinks: [
    {
      match: (url: URL) => url.hostname === "plugin.example.org",
      Component: () => "Plugin click",
      hoverCard: () => "Plugin hover",
    },
  ],
} as unknown as RegisteredPlugin;
const PLUGINS = [plugin];
const props = makeMentionCustomProps((event) => {
  event.preventDefault();
  mocks.follow(event.currentTarget.getAttribute("href"));
});

function EscapeReadReceipts({
  roomId,
  threadId,
}: {
  roomId: string;
  threadId?: string;
}) {
  useRoomEscapeReadReceipts({ roomId, threadId, hideActivity: false });
  return null;
}

function fixture() {
  const mx = createClient({ baseUrl: "https://example.org", userId: ME });
  mx.threadSupportPending = new Promise(() => {});
  const request = vi
    .spyOn(mx.http, "authedRequest")
    .mockResolvedValue({ chunk: [] });
  const source = new Room(SOURCE, mx, ME);
  const room = new Room(TARGET, mx, ME);
  source.name = "Source room";
  room.name = "Harbor operations";
  for (const known of [source, room]) {
    known.updateMyMembership("join");
    mx.store.storeRoom(known);
  }
  const makeThread = (id: string, label: string, destination = room) => {
    const root = event(id, label, { room: destination.roomId });
    root.setUnsigned({
      "m.relations": {
        "m.thread": {
          "io.mindroom.title": title(label, id, destination.roomId, 15).event,
        },
      },
    });
    destination
      .getUnfilteredTimelineSet()
      .addLiveEvent(root, { addToState: false });
    return destination.createThread(id, root, [], false);
  };
  const thread = makeThread(ROOT, "Berth plans");
  makeThread(ROOT, "Wrong room", source);
  makeThread(SECOND, "Cargo plans");
  const stopTrust = registerTrustClient(mx);
  const stopEdits = keepUnopenedThreadEditsShown(mx);
  const store = getLiveReplyStore(mx);
  const first = event("$reply", "The latest forecast.", { root: ROOT, ts: 20 });
  const summary = vi
    .spyOn(thread, "replyToEvent", "get")
    .mockReturnValue(first);
  room.emit(ThreadEvent.Update, thread);
  const config = {};
  const view = (
    links: React.ReactNode = (
      <>
        {renderMatrixMention(mx, SOURCE, href(), props, "Read update")}
        {renderMatrixMention(mx, SOURCE, href(SECOND), props)}
        <CheckedMessageLink href="https://plugin.example.org/1">
          Plugin
        </CheckedMessageLink>
        <button type="button">Outside</button>
      </>
    ),
    threadId?: string,
    roomId = SOURCE,
  ) => (
    <MemoryRouter>
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={config}>
          <EscapeReadReceipts roomId={roomId} threadId={threadId} />
          <MessageLinkCards roomId={roomId} plugins={PLUGINS}>
            {links}
          </MessageLinkCards>
        </ClientConfigProvider>
      </MatrixClientProvider>
    </MemoryRouter>
  );
  return {
    mx,
    room,
    thread,
    first,
    summary,
    store,
    request,
    view,
    stop: () => {
      stopEdits();
      stopTrust();
      store.clear();
      closeClient(mx);
    },
  };
}

const wait = (ms = HOVER_CARD_DELAY_MS) => {
  void act(() => {
    vi.advanceTimersByTime(ms);
  });
};
const pointer = (
  element: Element,
  type = "pointermove",
  pointerType = "mouse",
  relatedTarget?: Element,
) => {
  const event = new MouseEvent(type, { bubbles: true, relatedTarget });
  Object.assign(event, { pointerType });
  fireEvent(element, event);
};
const named = () => screen.getByRole("link", { name: "Read update" });
const automatic = () => screen.getByRole("link", { name: /Cargo plans/ });
const peek = () => screen.getByRole("dialog");
const openPeek = () => {
  pointer(named());
  wait();
  return within(peek());
};

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.clearAllMocks();
  f = fixture();
});
afterEach(() => {
  cleanup();
  f.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Thread Peek on message links", () => {
  it.each([ROOT, "$reply"])(
    "defers thread lookup for %s and previews the linked room without fetching history",
    (id) => {
      if (id !== ROOT) expect(f.room.findEventById(id)).toBeUndefined();
      const find = vi.spyOn(f.room, "getThread");
      const findSummaries = vi.spyOn(f.room, "getThreads");
      render(
        f.view(
          renderMatrixMention(f.mx, SOURCE, href(id), props, "Read update"),
        ),
      );
      pointer(named());
      wait(HOVER_CARD_DELAY_MS - 1);
      expect(find).not.toHaveBeenCalled();
      expect(findSummaries).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      wait(1);
      const card = within(peek());
      expect(card.getByText("Harbor operations")).toBeTruthy();
      expect(card.getByRole("heading", { name: "Berth plans" })).toBeTruthy();
      expect(card.getByText("The latest forecast.")).toBeTruthy();
      expect(card.getByText("M")).toBeTruthy();
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it.each([ROOT, "$earlier"])(
    "shows the correct reply and author when hovering %s within its own thread",
    async (id) => {
      vi.spyOn(f.mx, "supportsThreads").mockReturnValue(true);
      vi.spyOn(f.room, "membersLoaded").mockReturnValue(false);
      f.mx.reEmitter.reEmit(f.room, [RoomEvent.Redaction, RoomEvent.Timeline]);
      const earlierText = "The earlier forecast.";
      const newestText = "The newest forecast.";
      const earlier = event("$earlier", earlierText, { root: ROOT });
      await act(async () =>
        f.thread.timelineSet.addLiveEvent(earlier, { addToState: false }),
      );
      expect(f.room.findEventById("$earlier")).toBe(earlier);
      f.summary.mockReturnValue(
        event("$newest", newestText, { root: ROOT, sender: ME, ts: 30 }),
      );
      const link = renderMatrixMention(
        f.mx,
        TARGET,
        href(id),
        props,
        "Read update",
      );
      render(f.view(link, ROOT, TARGET));

      const card = openPeek();
      const linked = id === "$earlier";
      expect(card.getByText(linked ? earlierText : newestText)).toBeTruthy();
      expect(card.getByText(linked ? AGENT : ME)).toBeTruthy();
      expect(card.queryByText(linked ? newestText : earlierText)).toBeNull();
      if (linked) {
        void act(() => edit(earlier, { body: "The corrected forecast." }));
        expect(card.getByText("The corrected forecast.")).toBeTruthy();
        await act(async () => {
          const removal = event("$remove", "", {
            type: "m.room.redaction",
            content: { redacts: id },
          });
          removal.event.redacts = id;
          await f.room.addLiveEvents([removal], { addToState: false });
        });
        expect(card.getByText("No reply preview available.")).toBeTruthy();
        expect(card.queryByText("The corrected forecast.")).toBeNull();
        expect(card.queryByText(newestText)).toBeNull();
        fireEvent.click(named());
        expect(mocks.follow).toHaveBeenCalledWith(href(id));
      }
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it.each([ROOT, "$south"])(
    "shows the grouped attachment preview for %s",
    async (id) => {
      vi.spyOn(f.mx, "supportsThreads").mockReturnValue(true);
      const part = { version: 2, id: "photos", total: 2, role: "attachment" };
      const photos = ["north", "south"].map((side, index) =>
        event(`$${side}`, `${side}.png`, {
          root: ROOT,
          ts: 30 + index,
          content: {
            msgtype: "m.image",
            url: `mxc://example.org/${side}`,
            "io.mindroom.submission": { ...part, more: index === 0, index },
          },
        }),
      );
      await act(async () => {
        for (const reply of [f.first, ...photos]) {
          f.thread.timelineSet.addLiveEvent(reply, { addToState: false });
        }
      });
      vi.spyOn(f.thread, "length", "get").mockReturnValue(3);
      render(
        f.view(
          renderMatrixMention(f.mx, SOURCE, href(id), props, "Read update"),
        ),
      );
      const card = openPeek();
      expect(
        card.getByText(id === ROOT ? "north.png" : "south.png"),
      ).toBeTruthy();
      expect(card.queryByRole("img")).toBeNull();
      expect(card.getByText("2 replies")).toBeTruthy();
      expect(
        card.getByRole("link", { name: "Open thread" }).getAttribute("href"),
      ).toBe(
        withSearchParam(getHomeRoomPath(TARGET, id === ROOT ? undefined : id), {
          threadId: ROOT,
        }),
      );
    },
  );

  it("keeps a non-thread link’s title after a miss until the pointer leaves", () => {
    const lookUp = vi.spyOn(f.room, "getThreads");
    const link = renderMatrixMention(
      f.mx,
      SOURCE,
      href("$not-a-thread"),
      { ...props, title: "Native tooltip" },
      "Read update",
    );
    render(
      f.view(
        <>
          {link}
          <span>Outside</span>
        </>,
      ),
    );
    pointer(named());
    wait();
    expect(lookUp).toHaveBeenCalledTimes(1);
    pointer(named());
    expect(named().title).toBe("Native tooltip");
    wait();
    expect(lookUp).toHaveBeenCalledTimes(1);
    pointer(named(), "pointerout", "mouse", screen.getByText("Outside"));
    pointer(named());
    wait();
    expect(lookUp).toHaveBeenCalledTimes(2);
  });

  it("finds a bundle-only reply permalink and shows its sender’s target-room avatar", () => {
    const sender = "@mindroom_navigator:example.org";
    const bundled = event("$bundle", "A bundled forecast.", {
      root: ROOT,
      ts: 40,
      sender,
    });
    f.thread.rootEvent?.setUnsigned({
      "m.relations": {
        "m.thread": { "io.mindroom.latest_reply": bundled.event },
      },
    });
    const member = event("$navigator-member", "", {
      type: "m.room.member",
      sender,
      content: {
        membership: "join",
        displayname: "Navigator",
        avatar_url: "mxc://example.org/nav",
      },
    });
    member.event.state_key = sender;
    f.room.currentState.setStateEvents([member]);
    vi.spyOn(f.room, "membersLoaded").mockReturnValue(false);
    expect(f.room.findEventById("$bundle")).toBeUndefined();
    render(
      f.view(
        renderMatrixMention(
          f.mx,
          SOURCE,
          href("$bundle"),
          props,
          "Read update",
        ),
      ),
    );
    const card = openPeek();
    expect(card.getByText("A bundled forecast.")).toBeTruthy();
    expect(card.getByText(`Navigator (\u2066${sender}\u2069)`)).toBeTruthy();
    const avatar = card.getByAltText("");
    expect(avatar.getAttribute("src")).toBe(
      "https://example.org/_matrix/media/v3/thumbnail/example.org/nav?width=32&height=32&method=crop",
    );
    expect(avatar.closest('[aria-hidden="true"]')).toBeTruthy();
    fireEvent.error(avatar);
    expect(card.getByText("N").getAttribute("data-avatar-fallback-id")).toBe(
      sender,
    );
    expect(card.queryByAltText("")).toBeNull();
    const next = event("$next", "A newer forecast.", { root: ROOT, ts: 60 });
    void act(() => {
      f.summary.mockReturnValue(next);
      f.thread.emit(ThreadEvent.NewReply, f.thread, next);
    });
    expect(card.getByText("A bundled forecast.")).toBeTruthy();
    expect(card.queryByText("A newer forecast.")).toBeNull();
    const ignore = new MatrixEvent({
      type: "m.ignored_user_list",
      content: { ignored_users: { [sender]: {} } },
    });
    void act(() => {
      f.mx.store.storeAccountDataEvents([ignore]);
      f.mx.emit(ClientEvent.AccountData, ignore);
    });
    expect(card.getByText("No reply preview available.")).toBeTruthy();
    expect(card.queryByText(/A (bundled|newer) forecast\./)).toBeNull();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["around the link", "inside the link"])(
    "blocks hover and focus until a spoiler %s is revealed",
    (placement) => {
      const label = "Read update";
      const link = (text: string) => `<a href="${href()}">${text}</a>`;
      const spoiler = (text: string) =>
        `<span data-mx-spoiler="Plot">${text}</span>`;
      const html =
        placement === "around the link"
          ? spoiler(link(label))
          : link(spoiler(label));
      render(
        f.view(
          parse(
            html,
            getReactCustomHtmlParser(f.mx, SOURCE, {
              linkifyOpts: LINKIFY_OPTS,
            }),
          ),
        ),
      );
      const opener = document.querySelector<HTMLAnchorElement>(
        "a[data-mention-event-id]",
      )!;
      pointer(screen.getByText(label));
      wait();
      expect(screen.queryByRole("dialog")).toBeNull();
      void act(() => opener.focus());
      wait();
      expect(screen.queryByRole("dialog")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Plot" }));
      expect(openPeek().getByText("The latest forecast.")).toBeTruthy();
    },
  );

  it("changes targets without stacking cards and tolerates crossing to the automatic pill’s card", () => {
    render(f.view());
    pointer(named());
    pointer(automatic());
    wait();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(
      within(peek()).getByRole("heading", { name: "Cargo plans" }),
    ).toBeTruthy();
    pointer(automatic(), "pointerout", "mouse", screen.getByText("Outside"));
    wait(50);
    pointer(peek());
    wait();
    expect(peek()).toBeTruthy();
    pointer(screen.getByText("Outside"));
    wait();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the peek when crossing another link in its row, but switches after dwell", () => {
    render(
      f.view(
        <table>
          <tbody>
            <tr>
              <td>
                {renderMatrixMention(
                  f.mx,
                  SOURCE,
                  href(),
                  props,
                  "Read update",
                )}
              </td>
              <td>
                <CheckedMessageLink href="https://plugin.example.org/1">
                  Plugin
                </CheckedMessageLink>
              </td>
            </tr>
          </tbody>
        </table>,
      ),
    );
    const row = screen.getByRole("row");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
      new DOMRect(40, 100, 210, 24),
    );
    vi.spyOn(named(), "getBoundingClientRect").mockReturnValue(
      new DOMRect(48, 102, 80, 20),
    );
    openPeek();
    const original = peek();
    vi.spyOn(original, "getBoundingClientRect").mockReturnValue(
      new DOMRect(260, 102, 420, 220),
    );
    const plugin = screen.getByRole("link", { name: "Plugin" });
    const overPlugin = () => {
      const move = new MouseEvent("pointermove", {
        bubbles: true,
        clientX: 170,
        clientY: 110,
      });
      fireEvent(plugin, Object.assign(move, { pointerType: "mouse" }));
    };

    overPlugin();
    expect(peek()).toBe(original);
    wait(50);
    pointer(original);
    wait();
    expect(peek()).toBe(original);
    expect(screen.queryByRole("tooltip")).toBeNull();

    overPlugin();
    wait(HOVER_CARD_DELAY_MS - 1);
    expect(peek()).toBe(original);
    wait(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("tooltip").textContent).toBe("Plugin hover");
  });

  it("allows keyboard entry, then Escape returns focus without opening the peek again", () => {
    render(f.view());
    void act(() => named().focus());
    wait();
    const body = within(peek()).getByRole("region", { name: "Berth plans" });
    // The host excludes controls with no layout rects, which jsdom does not provide.
    vi.spyOn(body, "getClientRects").mockReturnValue([
      new DOMRect(),
    ] as unknown as DOMRectList);
    fireEvent.keyDown(named(), { key: "Tab" });
    expect(document.activeElement).toBe(body);
    fireEvent.keyDown(body, { key: "Escape" });
    expect(document.activeElement).toBe(named());
    expect(mocks.markMainTimelineAsRead).not.toHaveBeenCalled();
    wait();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a keyboard-focused peek after the timeline scrolls the link into view", () => {
    const { container } = render(f.view());
    void act(() => named().focus());
    // jsdom does not scroll the link into view on focus.
    fireEvent.scroll(container);
    wait();
    expect(peek()).toBeTruthy();
    fireEvent.scroll(container);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps focus in the peek when its available height changes", () => {
    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 400);
    const view = render(f.view());
    const rect = vi
      .spyOn(named(), "getBoundingClientRect")
      .mockReturnValue(new DOMRect(40, 60, 48, 20));
    const open = openPeek().getByRole("link", { name: "Open thread" });
    void act(() => open.focus());
    expect(document.activeElement).toBe(open);
    const height = peek().style.maxBlockSize;
    rect.mockReturnValue(new DOMRect(40, 100, 48, 20));
    view.rerender(f.view());
    expect(peek().style.maxBlockSize).not.toBe(height);
    expect(document.activeElement).toBe(open);
  });

  it("dismisses a hovered peek without marking the unfocused source thread read", () => {
    render(f.view(undefined, ROOT));
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    openPeek();
    fireEvent.keyDown(outside, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(mocks.markThreadAsRead).not.toHaveBeenCalled();
    expect(mocks.markMainTimelineAsRead).not.toHaveBeenCalled();
    fireEvent.keyDown(outside, { key: "Escape" });
    expect(mocks.markThreadAsRead).toHaveBeenCalledExactlyOnceWith(
      f.mx,
      SOURCE,
      ROOT,
      false,
    );
  });

  it("does not intercept source clicks or touch, and leaves plugin hover cards alone", () => {
    render(f.view());
    pointer(named(), "pointermove", "touch");
    wait();
    expect(screen.queryByRole("dialog")).toBeNull();
    openPeek();
    fireEvent.click(named());
    expect(mocks.follow).toHaveBeenCalledWith(href());
    expect(screen.queryByRole("dialog")).toBeNull();
    // The source mention handler still decides how modified clicks navigate.
    expect(fireEvent.click(named(), { ctrlKey: true })).toBe(false);
    expect(mocks.follow).toHaveBeenNthCalledWith(2, href());
    pointer(screen.getByRole("link", { name: "Plugin" }));
    wait();
    expect(screen.getByRole("tooltip").textContent).toBe("Plugin hover");
  });

  it("does not expose a known but unjoined destination or look up the same event in the source room", () => {
    f.room.updateMyMembership("invite");
    render(f.view());
    pointer(named());
    wait();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses a detached final edit when a title displaces the retained streaming reply", () => {
    edit(f.first, {
      body: "Checking.",
      "io.mindroom.stream_status": "streaming",
    });
    render(f.view());
    const card = openPeek();
    expect(getRetainedThreadSummaryReply(f.thread)).toBe(f.first);
    expect(card.getByText("Checking.")).toBeTruthy();
    const nextTitle = title("Revised berth plan");
    const detached = new MatrixEvent({ ...f.first.event });
    const finished = "The completed forecast.";
    edit(
      detached,
      { body: finished, "io.mindroom.stream_status": "completed" },
      110,
    );
    void act(() => {
      f.thread.rootEvent?.setUnsigned({
        "m.relations": {
          "m.thread": {
            latest_event: nextTitle.event,
            "io.mindroom.latest_reply": {
              ...detached.event,
              unsigned: {
                "m.relations": {
                  "m.replace": detached.replacingEvent()!.event,
                },
              },
            },
          },
        },
      });
      f.summary.mockReturnValue(nextTitle);
      f.thread.emit(ThreadEvent.Update, f.thread);
    });
    expect(
      card.getByRole("heading", { name: "Revised berth plan" }),
    ).toBeTruthy();
    expect(card.getByText(finished)).toBeTruthy();
    expect(card.queryByText("Checking.")).toBeNull();
    expect(f.first.getContent().body).toBe("Checking.");
    void act(() =>
      edit(f.first, { body: "A later edit to the forecast." }, 120),
    );
    expect(card.getByText("A later edit to the forecast.")).toBeTruthy();
    const next = event("$next", "A newly arrived reply.", {
      root: ROOT,
      ts: 130,
    });
    void act(() => {
      f.summary.mockReturnValue(next);
      f.thread.emit(ThreadEvent.NewReply, f.thread, next);
    });
    expect(card.getByText("A newly arrived reply.")).toBeTruthy();
    expect(card.queryByText("A later edit to the forecast.")).toBeNull();
  });

  it("refreshes after decryption and removes the selected reply’s listeners when the source disappears", async () => {
    const clear = event("$encrypted", "Now readable", { root: ROOT });
    const encrypted = event("$encrypted", "", {
      root: ROOT,
      type: "m.room.encrypted",
      content: { msgtype: undefined, body: undefined },
    });
    const on = vi.spyOn(encrypted, "on");
    const remove = vi.spyOn(encrypted, "removeListener");
    f.summary.mockReturnValue(encrypted);
    const view = render(f.view());
    const card = openPeek();
    expect(card.queryByText("Now readable")).toBeNull();
    await act(async () => {
      await encrypted.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: clear.event }),
      } as never);
    });
    expect(card.getByText("Now readable")).toBeTruthy();
    await act(async () => {
      view.rerender(f.view(<span>Source removed</span>));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    const tracked = on.mock.calls.find(
      ([type]) => type === MatrixEventEvent.Decrypted,
    );
    expect(tracked).toBeDefined();
    expect(remove.mock.calls).toContainEqual(tracked);
  });

  it("matches a committed answer to the revision the peek actually shows", () => {
    const original = event("$question", "Should I merge?", {
      root: ROOT,
      ts: 20,
      content: {
        "io.mindroom.interactive": {
          question_text: "Should I merge?",
          options: { "✅": "yes", "1": "yes" },
        },
      },
    });
    edit(original, { body: "A retracted revision." });
    const editId = original.replacingEvent()?.getId();
    expect(editId).toBeDefined();
    f.room.redactedBundledEdits.add(editId!);
    f.summary.mockReturnValue(original);
    f.room.relations.aggregateChildEvent(
      event("$winner", "", {
        type: "io.mindroom.interactive_answer",
        content: {
          version: 1,
          "m.relates_to": { rel_type: "m.reference", event_id: "$question" },
          revision_event_id: "$question",
          selection_key: "1",
          answerer_user_id: ME,
          "io.mindroom.suppress_push": true,
        },
      }),
    );
    render(f.view());
    expect(openPeek().getByText("You chose")).toBeTruthy();
  });

  it("cannot drop another reader’s live frames when its SDK copy is stale", () => {
    edit(f.first, {
      body: "A stale final edit.",
      "io.mindroom.stream_status": "completed",
    });
    f.store.ingest(
      TARGET,
      AGENT,
      {
        ...liveFrame,
        reply: f.first.getId()!,
        snapshot: { ...liveFrame.snapshot, md: "Newer live session" },
      },
      Date.now(),
    );
    render(f.view());
    expect(openPeek().getByText("A stale final edit.")).toBeTruthy();
    expect(f.store.get(TARGET, f.first.getId()!)?.docs.md).toBe(
      "Newer live session",
    );
  });

  it.each(["durable", "live"])(
    "omits trusted %s compaction seams in the peek",
    (source) => {
      const compactions = [
        {
          id: "compact",
          phase: "pre_turn",
          after_tool: 0,
          status: "success",
          before_tokens: 4000,
        },
      ];
      edit(f.first, {
        body: "Checking.",
        "io.mindroom.stream_status": "streaming",
        ...(source === "durable" && { "io.mindroom.compactions": compactions }),
      });
      render(f.view());
      const card = openPeek();
      if (source === "live") {
        void act(() =>
          f.store.ingest(
            TARGET,
            AGENT,
            {
              ...liveFrame,
              reply: f.first.getId()!,
              snapshot: {
                ...liveFrame.snapshot,
                md: "Live forecast",
                compactions,
              },
            },
            Date.now(),
          ),
        );
      }
      expect(
        card.getByText(source === "live" ? "Live forecast" : "Checking."),
      ).toBeTruthy();
      expect(
        card.queryByRole("button", { name: /compacted before replying/i }),
      ).toBeNull();
    },
  );

  it("shows trusted live frames, folds completed work, and keeps disclosures usable", () => {
    edit(f.first, {
      body: "Checking.",
      "io.mindroom.stream_status": "streaming",
    });
    render(f.view());
    const card = openPeek();
    const roomTimeline = vi.spyOn(f.room, "getLiveTimeline");
    void act(() =>
      f.store.ingest(
        TARGET,
        AGENT,
        {
          ...liveFrame,
          reply: f.first.getId()!,
          snapshot: { ...liveFrame.snapshot, md: "Live forecast" },
        },
        Date.now(),
      ),
    );
    expect(card.getByText("Live forecast")).toBeTruthy();
    expect(roomTimeline).not.toHaveBeenCalled();
    void act(() =>
      edit(
        f.first,
        {
          body: "Earlier work.\n\n🔧 `read_file` [1]\n\nThe final forecast.",
          format: "org.matrix.custom.html",
          formatted_body:
            "<p>Earlier work.</p><p>🔧 <code>read_file</code> [1]</p><p>The final forecast.</p>",
          "io.mindroom.ai_run": { version: 1, status: "completed" },
          "io.mindroom.tool_trace": {
            version: 2,
            events: [
              {
                type: "tool_call_completed",
                tool_name: "read_file",
                tool_call_id: "call_1",
              },
            ],
          },
        },
        110,
      ),
    );
    expect(card.getByText("The final forecast.")).toBeTruthy();
    expect(card.queryByText("Live forecast")).toBeNull();
    const fold = card.getByRole("button", { name: /worked/i });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold);
    expect(card.getByText("Earlier work.")).toBeTruthy();
  });

  it.each(["strong", "image"])(
    "shows the destination of a misleading %s label as text",
    (kind) => {
      const label = "https://expected.example";
      const destination = "https://elsewhere.example/path";
      const markup =
        kind === "strong"
          ? `<strong>${label}</strong>`
          : `<img src="mxc://example.org/badge" alt="${label}">`;
      edit(f.first, {
        body: label,
        format: "org.matrix.custom.html",
        formatted_body: `<p><a href="${destination}">${markup}</a></p>`,
      });
      render(f.view());
      const card = openPeek();
      expect(card.queryByRole("link", { name: label })).toBeNull();
      const text = card.getByText(destination);
      expect(text.closest("a")).toBeNull();
      fireEvent.click(text);
      expect(screen.getAllByRole("dialog")).toEqual([
        screen.getByRole("dialog", { name: "Berth plans" }),
      ]);
    },
  );

  it("renders a question passively without plugin controls, URL previews, attachment loads or nested peeks", () => {
    edit(f.first, {
      body: "Which route?",
      format: "org.matrix.custom.html",
      formatted_body: `<p>Which route?</p><a href="${href(SECOND)}">Other thread</a><img src="mxc://example.org/image" alt="Diagram"/><p>https://example.org/data</p>`,
      "test.plugin": true,
      "io.mindroom.interactive": {
        question_text: "Which route?",
        options: { "1": "North", "⬆️": "North" },
      },
    });
    render(f.view());
    const card = openPeek();
    expect(card.getAllByText("Which route?").length).toBeGreaterThan(0);
    expect(card.queryByRole("button", { name: /North/ })).toBeNull();
    expect(card.queryByRole("img", { name: "Diagram" })).toBeNull();
    expect(f.request).not.toHaveBeenCalled();
    expect(mocks.renderPlugin).not.toHaveBeenCalled();
    pointer(card.getByRole("link", { name: "Other thread" }));
    wait();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(card.getByRole("heading", { name: "Berth plans" })).toBeTruthy();
  });
});
