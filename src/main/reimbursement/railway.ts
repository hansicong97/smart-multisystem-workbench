import { validDate } from './batch.js';
import { railwayCity } from './railway-stations.js';

const trainNumber = /(?<![A-Za-z0-9])([GDCZTKYS][^\S\r\n]*\d{1,5})(?![A-Za-z0-9])/gu;
const stationLabel = /(出发站|始发站|发站|乘车站|到达站|终到站|到站|目的站)(?:[ \t]*:[ \t]*|[ \t]+|$)/gu;
const departureLabel = /出发站|始发站|发站|乘车站/u;
const compact = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');

function unique(values: Iterable<string>): string {
  const distinct = new Set(values);
  return distinct.size === 1 ? distinct.values().next().value ?? '' : '';
}

export function railwayTrainNumber(lines: readonly string[]) {
  const text = lines.join('\n').normalize('NFKC');
  const prefixed = Array.from(text.matchAll(trainNumber), (match) => compact(match[1]));
  const numbered = Array.from(text.matchAll(/车次[^\S\r\n]*:?[^\S\r\n]*(\d{4})(?!\d)/gu), (match) => match[1]);
  return unique([...prefixed, ...numbered]);
}

function station(value: string, labelled = false): string {
  const name = compact(value).replace(/站+$/u, '');
  return /^[\p{Script=Han}·-]{2,16}$/u.test(name) && (labelled || railwayCity(name)) ? name : '';
}

export function railwayStations(visualLines: readonly string[], train: string): [string, string] | null {
  const lines = visualLines.map((line) => line.normalize('NFKC'));
  const from = new Set<string>();
  const to = new Set<string>();
  for (const line of lines) {
    const labels = [...line.matchAll(stationLabel)];
    for (const [index, label] of labels.entries()) {
      const rest = line.slice(label.index + label[0].length, labels[index + 1]?.index);
      const cell = rest.split('\t').find((value) => value.trim()) ?? '';
      (departureLabel.test(label[1]) ? from : to).add(station(cell, true));
    }
  }
  if (from.size || to.size) {
    const first = unique(from);
    const last = unique(to);
    return first && last && first !== last ? [first, last] : null;
  }

  // The unlabelled railway face puts the station names either side of the
  // train code. Some text layers position the code on a separate visual row.
  const code = train.split('').join('[ \\t]*');
  const codePattern = new RegExp(`(?<![A-Za-z0-9])(?:车次[ \\t]*:?[ \\t]*)?${code}(?![A-Za-z0-9])`, 'u');
  const cells = (value: string) => value.split('\t').map((cell) => station(cell)).filter(Boolean);
  const routeLines = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const match = codePattern.exec(line);
    if (!match) continue;
    const left = cells(line.slice(0, match.index));
    const right = cells(line.slice(match.index + match[0].length));
    if (left.length || right.length) {
      if (left.length !== 1 || right.length !== 1) return null;
      routeLines.add(left[0] + '\t' + right[0]);
      continue;
    }
    for (const adjacent of [lines[index - 1], lines[index + 1]]) {
      if (!adjacent) continue;
      const names = cells(adjacent);
      if (names.length > 2) return null;
      if (names.length === 2) routeLines.add(names.join('\t'));
    }
  }
  const route = unique(routeLines);
  if (!route) return null;
  const [first, last] = route.split('\t');
  return first !== last ? [first, last] : null;
}

const dateParts = String.raw`(20\d{2})[年./-](\d{1,2})[月./-](\d{1,2})(?!\d)日?`;
const clock = String.raw`([01]?\d|2[0-3]):([0-5]\d)(?!\d)`;
const space = '[ \\t]*';
const arrivalLabel = '(?:预计)?(?:到达|抵达|到站)';
const arrivalPrefix = new RegExp(`${arrivalLabel}(?:日期|时间)${space}:?${space}${dateParts}(?:${space}${clock})?`, 'gu');
const arrivalSuffix = new RegExp(`${dateParts}${space}${clock}${space}${arrivalLabel}`, 'gu');
const departurePrefix = new RegExp(`(?:开车时间|出发时间|发车时间|离开时间)${space}:?${space}(?:${dateParts}${space})?${clock}`, 'gu');
const departureSuffix = new RegExp(`${clock}${space}(?:开车|发车|开(?=$|[ \\t]))`, 'gmu');
const timeIn = (hours: string | undefined, minutes: string | undefined) =>
  hours && minutes ? hours.padStart(2, '0') + ':' + minutes : '';

export function railwayTimes(lines: readonly string[]) {
  const text = lines.join('\n').normalize('NFKC');
  const arrivals = [...text.matchAll(arrivalPrefix), ...text.matchAll(arrivalSuffix)].map((match) => {
    const [, year, month, day, hours, minutes] = match;
    return { date: [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-'), time: timeIn(hours, minutes) };
  });
  const date = unique(arrivals.map(({ date }) => date));
  const departureTime = unique([
    ...Array.from(text.matchAll(departurePrefix), (match) => timeIn(match[4], match[5])),
    ...Array.from(text.matchAll(departureSuffix), (match) => timeIn(match[1], match[2])),
  ]);
  return { arrivalDate: validDate(date) ? date : '', departureTime, arrivalTime: date ? unique(arrivals.map(({ time }) => time).filter(Boolean)) : '' };
}
