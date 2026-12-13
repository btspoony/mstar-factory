/** Factory Soft is the one style family the shell exposes; its dark values are
 * fixed at launch. Paired light values stay recorded for a future family, not
 * as a selectable mode. */
export const STYLE_ID = "factory-soft";
export type StyleId = typeof STYLE_ID;

export const STYLE_NAME = "晨星柔光 · Factory Soft";

/** The appearance every window shows; there is no switching or stored preference. */
export const DEFAULT_APPEARANCE = "dark" as const;
export type FixedAppearance = typeof DEFAULT_APPEARANCE;

export const DESIGNME_SOURCE =
  "DesignMe · Soft (https://github.com/bydesignme/designme-dev, commit 4af23ba27e97c8df09dd8acde2e8dd5f71e11771)";

/** The exact upstream MIT text, kept in the shipped code so it travels inside
 * the packaged app rather than in repository-only documentation. */
export const DESIGNME_LICENSE = `${DESIGNME_SOURCE}
Adapted into Factory Soft interaction, shape and state decisions for the Morning Star Factory desktop shell. No upstream runtime, photos, avatars, fonts, brand marks or sounds are included.

MIT License

Copyright (c) 2026 DesignMe

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
