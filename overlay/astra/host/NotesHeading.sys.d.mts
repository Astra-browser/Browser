/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The host's shared heading rule (`NotesHeading.sys.mjs`, F-033). The editor
 *  imports the host's own source so the two cannot disagree. */
export const HEADING_LINE_MAX: number;
export function headingText(line: string): string | null;
export function withoutHeadingMarker(line: string): string;
