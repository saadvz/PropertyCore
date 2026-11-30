import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, staysFrom } from "./calendar";
import { writeReport } from "./report";
import { SIM_ZONE, simWorld, type SimProperty, type SimWorld } from "./world";

/**
 * Four weeks of stays through the nightly stay check (saadvz/PropertyCore#239), shown by simulation instead of
 * waiting four weeks. Five made-up stays, 22 nights, at a property with one outdoor camera and three house rules the
 * cameras can watch. The service runs from Saturday 2 January to Tuesday 2 February 2027 on a stepped clock, 30
 * minutes a step. Each night the check runs on its own, half an hour after the host's check time.
 *
 * The camera events are made up. They are shaped like what the counting week has stored so far: a few events a
 * night, more than half of them ones Ring kept no recording for, and now and then a car in view that isn't the
 * guests'. The counter here answers exactly what the scenario says each event shows, so this proves the check's
 * clock, windows, rules, allowances and thresholds. It says nothing about how well a real camera is counted: that
 * is the counting week's job.
 *
 * "The host's own nightly review" is made up too: REVIEW below is what a host watching the house would have written
 * down each night. The check's alerts are compared with it.
 */

const SLOW = 600_000;
const HOST = "+15555550100";
const ANA = "+15555550101";
const CAMERA = "sim-cam-front";
type Kind = "people" | "pets" | "vehicles";
type Shows = { people?: number; vehicles?: number; animals?: number } | "no-recording";

/** Eastern Standard Time all month: local time plus five hours. */
const est = (day: string, time: string) => new Date(`${day}T${time}:00-05:00`).toISOString();
const FIRST = "2027-01-04";
const STAYS = staysFrom(FIRST, [[4, 0], [3, 2], [4, 2], [4, 2], [7, 0]], "sim-stay");
const NIGHTS = STAYS.flatMap((stay) => Array.from({ length: (Date.parse(stay.checkout) - Date.parse(stay.checkIn)) / 86_400_000 }, (_, i) => addDays(stay.checkIn, i)));
const LAST_NIGHTS = new Set(STAYS.map((stay) => addDays(stay.checkout, -1)));

/** What the made-up host saw each night that broke a rule. Every other night, the host saw nothing wrong. */
const REVIEW: Record<string, Kind[]> = {
  "2027-01-09": ["people"], // a Saturday party, eleven at the door
  "2027-01-13": ["pets"], // a dog nobody asked about (the host allows it the next morning)
  "2027-01-20": ["vehicles"], // four cars
  "2027-01-26": ["people"], // eight people, seen twice
  "2027-01-28": ["vehicles"], // four cars, seen twice
  "2027-01-29": ["people"], // eight people for an hour, and Ring kept no recording of either event
  "2027-01-30": ["vehicles"], // three guest cars, seen once, after the host had marked a car flag false
  "2027-01-31": ["people"], // seven people the morning of checkout
};

/** The night's own events, on top of the everyday ones. [local day offset from the night, local time, what the still shows] */
const SPECIAL: Record<string, [dayAfter: 0 | 1, time: string, shows: Shows][]> = {
  "2027-01-09": [[0, "21:30", { people: 9, vehicles: 2 }], [0, "22:15", { people: 11, vehicles: 2 }]],
  "2027-01-13": [[0, "18:30", { people: 2, animals: 1 }]],
  // The host allows the dog on 14 January, so this one is no break and no flag.
  "2027-01-15": [[0, "17:10", { people: 2, animals: 1 }]],
  "2027-01-20": [[0, "19:45", { people: 3, vehicles: 4 }]],
  // A neighbour's car in view: the counter says three, the host's review says two. A false flag.
  "2027-01-21": [[0, "18:00", { people: 1, vehicles: 3 }]],
  // The neighbour's car again, after the host marked the flag false: one sighting no longer flags.
  "2027-01-22": [[0, "18:05", { people: 1, vehicles: 3 }]],
  "2027-01-26": [[0, "20:00", { people: 8, vehicles: 2 }], [0, "21:00", { people: 8, vehicles: 2 }]],
  "2027-01-28": [[0, "19:00", { people: 2, vehicles: 4 }], [0, "21:30", { people: 2, vehicles: 4 }]],
  "2027-01-29": [[0, "20:00", "no-recording"], [0, "21:00", "no-recording"]],
  "2027-01-30": [[0, "19:15", { people: 3, vehicles: 3 }]],
  "2027-01-31": [[1, "09:00", { people: 7, vehicles: 2 }]],
};

/** Every stay night's ordinary comings and goings, all inside the rules. About three in five of the 8:10 PM events have no recording. */
function everyday(night: string, index: number): [time: string, shows: Shows][] {
  return [
    ["17:45", { people: 2 + (index % 3), vehicles: 1 + (index % 2) }],
    ["20:10", [0, 1, 3].includes(index % 5) ? "no-recording" : { people: 1, vehicles: 1 }],
    ["22:20", { people: index % 2, vehicles: 2 }],
  ];
}

let w: SimWorld;
let p: SimProperty;
let events = 0;
let unrecorded = 0;
let offStay = 0;
const results: Record<string, { status: string; flags?: { kind: Kind; peak: number; sightings: number }[]; unchecked?: { kind: string; why: string }[] }> = {};

beforeAll(async () => {
  w = await simWorld({ start: "2027-01-02T15:00:00.000Z", features: ["cameras", "stay-check"] });
  p = w.addProperty("Scratch Lane");
  p.setStays(STAYS);
  await p.setUpCleaning({ host: HOST, cleaner: ANA, cleanerName: "Ana" });
  await p.connectCameras([{ id: CAMERA, name: "Front door" }]);
  // The host's rules, in the host's words, each read back as a check. The check time is left at 11 PM.
  await p.tool("save_house_rules", {
    rules: [
      { text: "No more than 6 guests", check: { kind: "people", max: 6 } },
      { text: "No pets", check: { kind: "pets" } },
      { text: "No more than 2 cars", check: { kind: "vehicles", max: 2 } },
      { text: "No smoking" },
    ],
  });

  const see = (at: string, shows: Shows) => {
    events += 1;
    if (shows === "no-recording") unrecorded += 1;
    w.at(at, "", () => p.motion(CAMERA, shows));
  };
  NIGHTS.forEach((night, index) => {
    for (const [time, shows] of everyday(night, index)) see(est(night, time), shows);
    for (const [dayAfter, time, shows] of SPECIAL[night] ?? []) see(est(addDays(night, dayAfter), time), shows);
  });
  // Between stays the camera still sees things: a cleaning crew at 1 PM on every checkout day, and people at the
  // house on the empty nights. None of it is a guest's doing, and none of it may count against a stay.
  for (const stay of STAYS) {
    offStay += 1;
    w.at(est(stay.checkout, "13:00"), "", () => p.motion(CAMERA, { people: 8, vehicles: 3 }));
  }
  for (const empty of ["2027-01-11", "2027-01-12", "2027-01-17", "2027-01-18", "2027-01-23", "2027-01-24"]) {
    offStay += 1;
    w.at(est(empty, "21:00"), "", () => p.motion(CAMERA, { people: 10, vehicles: 5, animals: 2 }));
  }

  // The host, the mornings after: the dog is fine for this stay; the third car was the neighbour's.
  w.at(est("2027-01-14", "09:00"), "Thursday 14 Jan, 9 AM: the host says the dog is allowed for this stay", () => p.tool("allow_for_stay", { checkIn: "2027-01-13", allow: ["pets"] }));
  w.at(est("2027-01-22", "09:00"), "Friday 22 Jan, 9 AM: the host says last night's car flag was wrong, it was the neighbour's car", () => p.tool("mark_flag_false", { kind: "vehicles" }));

  await w.runUntil("2027-02-02T17:00:00.000Z", { stepMinutes: 30 });
  for (const night of NIGHTS) results[night] = (await p.tool("check_night", { date: night })).structured as (typeof results)[string];
}, SLOW);

const told = () => w.hostNews.filter((news) => news.text.startsWith("Tonight at")).map((news) => [news.at, news.text]);
/** A night with nothing flagged can still be told: some of its events couldn't be counted. That is a note, not an alert. */
const isNote = (text: string) => text.includes("nothing on camera broke the house rules");
const alerts = () => told().filter(([, text]) => !isNote(text!));
const notes = () => told().filter(([, text]) => isNote(text!));
const flaggedNights = () => alerts().map(([at]) => nightOf(at!));
const notedNights = () => notes().map(([at]) => nightOf(at!));
/** The night an alert belongs to: told the same local night, or the next morning for a stay's last night. */
function nightOf(at: string): string {
  const local = new Date(Date.parse(at) - 5 * 3_600_000).toISOString();
  const day = local.slice(0, 10);
  // Told before the evening: it is the night before's.
  return local.slice(11, 13) < "18" ? addDays(day, -1) : day;
}

afterAll(() => {
  if (!w) return;
  const flagged = new Set(flaggedNights());
  const breaks = Object.keys(REVIEW);
  const caught = breaks.filter((night) => flagged.has(night));
  const missed = breaks.filter((night) => !flagged.has(night));
  const falseFlags = [...flagged].filter((night) => !REVIEW[night]);
  const noted = notedNights();
  const tellAt = new Map(told().map(([at, text]) => [nightOf(at!), { at: at!, text: text! }]));
  const time = (at: string) => new Intl.DateTimeFormat("en-US", { timeZone: SIM_ZONE, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(at));
  writeReport(w, "stay-nights-four-weeks", {
    title: "Four weeks of stays through the nightly stay check (#239)",
    about:
      "Five made-up stays, 22 nights, from Monday 4 January to Monday 1 February 2027, at a property with one outdoor camera and three rules the cameras can watch: no more than 6 guests, no pets, no more than 2 cars. The service ran on a simulated clock, 30 minutes a step. The camera events and the host's own nightly review are both made up; the counter answers exactly what the scenario says each event shows, so this tests the check and its clock, not how well a real camera is counted.",
    found: [
      `Every one of the ${NIGHTS.length} nights was checked once, on its own: half an hour after 11 PM, or an hour after when an event was still not counted, and after the 11 AM checkout for a stay's last night.`,
      `The made-up host's review has ${breaks.length} nights with a rule break. The check told the host about ${caught.length} of them, each once.`,
      `It missed ${missed.length} as rule breaks, on ${missed.map((night) => night.slice(8)).join(" and ")} January. One was seen only in events Ring kept no recording for: nothing is flagged, but the host is told that night that two events couldn't be counted and to look in the camera's own app. The other was one sighting of three cars after the host had marked a car flag false, which raised that flag to two sightings a night.`,
      `It raised ${falseFlags.length} false flag${falseFlags.length === 1 ? "" : "s"} in ${NIGHTS.length} nights (${flagged.size} alerts in all): a neighbour's car counted as a guest's. After the host marked it false, the same car the next night raised nothing.`,
      "A dog flagged on the first night of a stay was not flagged again once the host allowed pets for that stay.",
      `${events} camera events fell inside stays, ${unrecorded} of them with no recording. ${offStay} more fell between stays, some far over the rules (a cleaning crew, people at the empty house): none was counted and none raised anything.`,
      `On ${noted.length} nights with nothing flagged the host still got a short note, because an event that night couldn't be counted. With about one event in five unrecorded in this scenario, the host heard something on ${flagged.size + noted.length} of ${NIGHTS.length} nights.`,
      "The other nights were silent, and no text about any of this went to anyone. The host hears it from their own agent.",
    ],
    tables: [
      {
        heading: "Night by night",
        columns: ["Night", "Host's review (made up)", "The check", "Host told"],
        rows: NIGHTS.map((night) => {
          const result = results[night]!;
          const alert = tellAt.get(night);
          const check = alert ? alert.text.replace(/^Tonight at Scratch Lane: /, "") : result.unchecked?.some((item) => /counted/.test(item.why)) ? `Nothing flagged. ${result.unchecked.find((item) => /counted/.test(item.why))!.why}` : "Nothing flagged.";
          return [night, REVIEW[night] ? `Rule break: ${REVIEW[night]!.join(", ")}` : "Nothing wrong", check, alert ? time(alert.at) : "Not told"];
        }),
      },
    ],
    timeZone: SIM_ZONE,
    hide: ["wake", "log", "camera", "text-out", "text-in"],
  });
  w.close();
});

describe("four weeks of stays through the nightly stay check (#239), simulated", () => {
  it("tells the host once for each night the cameras showed a rule break, with the count and the time", () => {
    // An alert also says so when another event that night couldn't be counted.
    const also = " Also, a camera event at 8:10 PM on the Front door camera couldn't be counted, so it wasn't checked. You can look for it in the camera's own app.";
    expect(alerts()).toEqual([
      // Told at midnight, an hour after 11 PM and not half an hour: that night had an event still not counted.
      [est("2027-01-10", "00:00"), `Tonight at Scratch Lane: 11 people on camera at 10:15 PM, and the house rules allow 6.${also} Clip: Front door camera, 10:14 PM.`],
      [est("2027-01-13", "23:30"), "Tonight at Scratch Lane: An animal on camera at 6:30 PM, and the house rules say no pets. Clip: Front door camera, 6:29 PM."],
      [est("2027-01-20", "23:30"), "Tonight at Scratch Lane: 4 cars on camera at 7:45 PM, and the house rules allow 2. Clip: Front door camera, 7:44 PM."],
      [est("2027-01-22", "00:00"), `Tonight at Scratch Lane: 3 cars on camera at 6:00 PM, and the house rules allow 2.${also} Clip: Front door camera, 5:59 PM.`],
      [est("2027-01-27", "00:00"), `Tonight at Scratch Lane: 8 people on camera at 8:00 PM, and the house rules allow 6.${also} Clip: Front door camera, 7:59 PM.`],
      [est("2027-01-29", "00:00"), `Tonight at Scratch Lane: 4 cars on camera at 7:00 PM, and the house rules allow 2.${also} Clip: Front door camera, 6:59 PM.`],
      // A stay's last night runs to the 11 AM checkout, so the morning's seven people are told after it: at noon, since an event was still not counted.
      [est("2027-02-01", "12:00"), `Tonight at Scratch Lane: 7 people on camera at 9:00 AM, and the house rules allow 6.${also} Clip: Front door camera, 8:59 AM.`],
    ]);
  });

  it("tells the host about a night whose events couldn't be counted, even when nothing was flagged", () => {
    const one = "Tonight at Scratch Lane: nothing on camera broke the house rules, but a camera event at 8:10 PM on the Front door camera couldn't be counted, so it wasn't checked. You can look for it in the camera's own app.";
    expect(notes()).toEqual([
      [est("2027-01-05", "00:00"), one],
      [est("2027-01-06", "00:00"), one],
      // A stay's last night is told after its checkout.
      [est("2027-01-08", "12:00"), one],
      [est("2027-01-11", "12:00"), one],
      [est("2027-01-15", "00:00"), one],
      [est("2027-01-17", "12:00"), one],
      [est("2027-01-20", "00:00"), one],
      [est("2027-01-26", "00:00"), one],
      // 29 January: the host saw eight people, in two events Ring kept no recording for.
      [est("2027-01-30", "00:00"), "Tonight at Scratch Lane: nothing on camera broke the house rules, but 2 camera events between 8:00 PM and 9:00 PM on the Front door camera couldn't be counted, so they weren't checked. You can look for them in the camera's own app."],
      [est("2027-01-31", "00:00"), one],
    ]);
  });

  it("measures itself against the host's review: six of eight breaks told, two missed, one false flag", () => {
    const flagged = flaggedNights();
    const breaks = Object.keys(REVIEW);
    expect(breaks.filter((night) => flagged.includes(night))).toEqual(["2027-01-09", "2027-01-13", "2027-01-20", "2027-01-26", "2027-01-28", "2027-01-31"]);
    // Missed: the break seen only in events with no recording, and the single sighting under the raised threshold.
    expect(breaks.filter((night) => !flagged.includes(night))).toEqual(["2027-01-29", "2027-01-30"]);
    // The first of those is not silent: the host is told that night's events couldn't be counted, and where to look.
    expect(notedNights()).toContain("2027-01-29");
    // False: the neighbour's car, once. One false flag in 22 nights and 7 alerts.
    expect(flagged.filter((night) => !REVIEW[night])).toEqual(["2027-01-21"]);
  });

  it("checks every night of every stay once, and no night between stays", () => {
    const ledger = p.read("host-alerts.json") as { nights: string[] };
    expect([...ledger.nights].sort()).toEqual(NIGHTS);
    expect(NIGHTS).toHaveLength(22);
  });

  it("lists an event Ring kept no recording for as not counted, and never guesses what it showed", () => {
    // 29 January: the host saw eight people; both events of them had no recording. Nothing is flagged, and the night says why.
    expect(results["2027-01-29"]!.status).toBe("clean");
    expect(results["2027-01-29"]!.unchecked).toContainEqual({ kind: "people", why: "2 camera events weren't counted." });
    const uncountedNights = NIGHTS.filter((night) => results[night]!.unchecked?.some((item) => /counted/.test(item.why)));
    expect(uncountedNights.length).toBeGreaterThan(NIGHTS.length / 2);
  });

  it("stops flagging what the host allowed for one stay, and what the host marked false needs a second sighting", () => {
    expect(results["2027-01-15"]).toMatchObject({ status: "clean", unchecked: expect.arrayContaining([{ kind: "pets", why: "The host allowed this for the stay." }]) });
    // The neighbour's car again on the 22nd: one sighting, no flag. Four cars twice on the 28th still flags.
    expect(results["2027-01-22"]!.status).toBe("clean");
    expect(results["2027-01-28"]!.flags).toMatchObject([{ kind: "vehicles", peak: 4, sightings: 2 }]);
    expect(results["2027-01-30"]!.status).toBe("clean");
  });

  it("counts nothing that happened between stays, and holds none of it against a stay", () => {
    // Every event inside a stay that Ring had a recording for was counted once; the 11 between stays never were.
    expect(w.counter.seen).toBe(events - unrecorded);
    expect(offStay).toBe(11);
  });

  it("sends no text about a night to anyone", () => {
    expect(w.texts().filter((text) => /on camera|Tonight at/.test(text.body))).toEqual([]);
  });
});
