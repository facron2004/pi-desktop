import type { ReactNode } from 'react'
import { fileTone, type FileTone } from '../lib/files'

/** A bold monogram, sized so two or three letters stay legible at 15px. */
function monogram(
  label: string,
  size: number,
  letterSpacing = label.length > 2 ? '-0.35' : '-0.3',
  style?: 'italic'
): ReactNode {
  return (
    <text
      x="8"
      y={8 + size * 0.35}
      textAnchor="middle"
      fontSize={size}
      letterSpacing={letterSpacing}
      fontStyle={style}
      fill="currentColor"
      className="file-icon__mark"
    >
      {label}
    </text>
  )
}

/** The JavaScript and TypeScript marks are squares by definition. */
function brandSquare(label: string, fill: string, ink: string, size: number): ReactNode {
  return (
    <>
      <rect x="1.1" y="1.1" width="13.8" height="13.8" rx="3" fill={fill} />
      <rect x="1.45" y="1.45" width="13.1" height="13.1" rx="2.7" fill="none" stroke="#000" strokeOpacity=".18" strokeWidth=".7" />
      <text
        x="8"
        y={8 + size * 0.35}
        textAnchor="middle"
        fontSize={size}
        letterSpacing="-0.5"
        fill={ink}
        className="file-icon__mark"
      >
        {label}
      </text>
    </>
  )
}

/**
 * One mark per tone, built to read without a tile around it. The language
 * monograms stay where the word is the mark (C, C++, C#, Go, PHP); everything
 * else draws the thing every editor's file tree teaches the eye — a coffee cup
 * for Java, a gem for Ruby, braces for JSON, a snake for Python, a bird for
 * Swift, the Vue chevron, the Svelte S, the Kotlin K.
 *
 * The Python, Swift and Svelte glyphs adapt those projects' own marks (via
 * Devicon and Simple Icons) to the 16-unit grid; the rest were drawn here.
 */
const GLYPHS: Record<FileTone, ReactNode> = {
  ts: brandSquare('TS', 'var(--file-ts)', 'var(--file-ts-ink)', 7.9),
  js: brandSquare('JS', 'var(--file-js)', 'var(--file-js-ink)', 8.2),
  json: (
    <path
      d="M6.3 2.5c-1.3 0-1.9.8-1.9 2.1v1.6c0 1-.5 1.5-1.5 1.8 1 .3 1.5.8 1.5 1.8v1.6c0 1.3.6 2.1 1.9 2.1M9.7 2.5c1.3 0 1.9.8 1.9 2.1v1.6c0 1 .5 1.5 1.5 1.8-1 .3-1.5.8-1.5 1.8v1.6c0 1.3-.6 2.1-1.9 2.1"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  style: (
    <path
      d="M6.3 2.4 4.7 13.6M11.3 2.4 9.7 13.6M2.4 5.9h11.2M2.1 10.1h11.2"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  ),
  html: (
    <path
      d="M5.9 3.8 2.2 8l3.7 4.2M10.1 3.8 13.8 8l-3.7 4.2"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  xml: (
    <>
      <path
        d="M2.6 2.7h4.4l6.3 6.3-4.3 4.3-6.4-6.4V2.7Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="5.4" cy="5.5" r="1" fill="currentColor" />
    </>
  ),
  vue: (
    <>
      <path d="M2.2 3.6h2.7L8 9.1l3.1-5.5h2.7L8 13.6 2.2 3.6Z" fill="var(--file-vue)" />
      <path d="M4.9 3.6h2.2L8 5.2l.9-1.6h2.2L8 9.9 4.9 3.6Z" fill="var(--file-vue-inner)" />
    </>
  ),
  svelte: (
    <g transform="translate(0.85 0.85) scale(0.595)">
      <path
        d="M10.354 21.125a4.44 4.44 0 0 1-4.765-1.767 4.109 4.109 0 0 1-.703-3.107 3.898 3.898 0 0 1 .134-.522l.105-.321.287.21a7.21 7.21 0 0 0 2.186 1.092l.208.063-.02.208a1.253 1.253 0 0 0 .226.83 1.337 1.337 0 0 0 1.435.533 1.231 1.231 0 0 0 .343-.15l5.59-3.562a1.164 1.164 0 0 0 .524-.778 1.242 1.242 0 0 0-.211-.937 1.338 1.338 0 0 0-1.435-.533 1.23 1.23 0 0 0-.343.15l-2.133 1.36a4.078 4.078 0 0 1-1.135.499 4.44 4.44 0 0 1-4.765-1.766 4.108 4.108 0 0 1-.702-3.108 3.855 3.855 0 0 1 1.742-2.582l5.589-3.563a4.072 4.072 0 0 1 1.135-.499 4.44 4.44 0 0 1 4.765 1.767 4.109 4.109 0 0 1 .703 3.107 3.943 3.943 0 0 1-.134.522l-.105.321-.286-.21a7.204 7.204 0 0 0-2.187-1.093l-.208-.063.02-.207a1.255 1.255 0 0 0-.226-.831 1.337 1.337 0 0 0-1.435-.532 1.231 1.231 0 0 0-.343.15L8.62 9.368a1.162 1.162 0 0 0-.524.778 1.24 1.24 0 0 0 .211.937 1.338 1.338 0 0 0 1.435.533 1.235 1.235 0 0 0 .344-.151l2.132-1.36a4.067 4.067 0 0 1 1.135-.498 4.44 4.44 0 0 1 4.765 1.766 4.108 4.108 0 0 1 .702 3.108 3.857 3.857 0 0 1-1.742 2.583l-5.589 3.562a4.072 4.072 0 0 1-1.135.499m10.358-17.95C18.484-.015 14.082-.96 10.9 1.068L5.31 4.63a6.412 6.412 0 0 0-2.896 4.295 6.753 6.753 0 0 0 .666 4.336 6.43 6.43 0 0 0-.96 2.396 6.833 6.833 0 0 0 1.168 5.167c2.229 3.19 6.63 4.135 9.812 2.108l5.59-3.562a6.41 6.41 0 0 0 2.896-4.295 6.756 6.756 0 0 0-.665-4.336 6.429 6.429 0 0 0 .958-2.396 6.831 6.831 0 0 0-1.167-5.168Z"
        fill="currentColor"
      />
    </g>
  ),
  python: (
    <g transform="translate(0 -0.55) scale(0.125)">
      <path
        d="M63.391 1.988c-4.222.02-8.252.379-11.8 1.007-10.45 1.846-12.346 5.71-12.346 12.837v9.411h24.693v3.137H29.977c-7.176 0-13.46 4.313-15.426 12.521-2.268 9.405-2.368 15.275 0 25.096 1.755 7.311 5.947 12.519 13.124 12.519h8.491V67.234c0-8.151 7.051-15.34 15.426-15.34h24.665c6.866 0 12.346-5.654 12.346-12.548V15.833c0-6.693-5.646-11.72-12.346-12.837-4.244-.706-8.645-1.027-12.866-1.008zM50.037 9.557c2.55 0 4.634 2.117 4.634 4.721 0 2.593-2.083 4.69-4.634 4.69-2.56 0-4.633-2.097-4.633-4.69-.001-2.604 2.073-4.721 4.633-4.721z"
        fill="var(--file-python)"
        transform="translate(0 10.26)"
      />
      <path
        d="M91.682 28.38v10.966c0 8.5-7.208 15.655-15.426 15.655H51.591c-6.756 0-12.346 5.783-12.346 12.549v23.515c0 6.691 5.818 10.628 12.346 12.547 7.816 2.297 15.312 2.713 24.665 0 6.216-1.801 12.346-5.423 12.346-12.547v-9.412H63.938v-3.138h37.012c7.176 0 9.852-5.005 12.348-12.519 2.578-7.735 2.467-15.174 0-25.096-1.774-7.145-5.161-12.521-12.348-12.521h-9.268zM77.809 87.927c2.561 0 4.634 2.097 4.634 4.692 0 2.602-2.074 4.719-4.634 4.719-2.55 0-4.633-2.117-4.633-4.719 0-2.595 2.083-4.692 4.633-4.692z"
        fill="var(--file-python-yellow)"
        transform="translate(0 10.26)"
      />
    </g>
  ),
  rust: (
    <>
      <g fill="var(--file-rust)">
        {[0, 36, 72, 108, 144, 180, 216, 252, 288, 324].map((angle) => (
          <path
            key={angle}
            d="M6.88 3.05 7.32.75h1.36l.44 2.3Z"
            transform={`rotate(${angle} 8 8)`}
          />
        ))}
        <circle cx="8" cy="8" r="5.15" />
      </g>
      <text
        x="8"
        y="10.65"
        textAnchor="middle"
        fontSize="7.6"
        fill="var(--file-rust-ink)"
        className="file-icon__mark"
      >
        R
      </text>
    </>
  ),
  go: monogram('GO', 8.5, '-0.4', 'italic'),
  c: monogram('C', 10.2),
  cpp: monogram('C++', 7.1, '-0.55'),
  csharp: monogram('C#', 8.2),
  java: (
    <>
      <g fill="none" stroke="var(--file-java-steam)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.6 2.1c-.9.8.5 1.4-.3 2.3M8.2 2.1c-.9.8.5 1.4-.3 2.3" />
      </g>
      <path d="M3.4 5.6h7.2v3.1c0 2-1.6 3.5-3.6 3.5S3.4 10.7 3.4 8.7V5.6Z" fill="currentColor" />
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10.6 6.4h1.1a1.6 1.6 0 0 1 1.6 1.6v.5a1.6 1.6 0 0 1-1.6 1.6h-1.2" strokeWidth="1.5" />
        <path d="M2.6 13.3h8.7" strokeWidth="1.5" />
      </g>
    </>
  ),
  kotlin: (
    <>
      <path d="M5.8 8 9.2 8 14 2.2h-3.5L5.8 8Z" fill="var(--file-kotlin-2)" />
      <rect x="2.8" y="2.2" width="2.9" height="11.6" rx=".5" fill="var(--file-kotlin)" />
      <path d="M5.8 8 9.2 8l4.7 5.8h-3.5L5.8 8Z" fill="var(--file-kotlin-accent)" />
    </>
  ),
  swift: (
    <path
      d="M85 96.5c-11.11 6.13-26.38 6.76-41.75.47A64.53 64.53 0 0113.84 73a50 50 0 0010.85 6.32c15.87 7.1 31.73 6.61 42.9 0-15.9-11.66-29.4-26.82-39.46-39.2a43.47 43.47 0 01-5.29-6.82c12.16 10.61 31.5 24 38.38 27.79a271.77 271.77 0 01-27-32.34 266.8 266.8 0 0044.47 34.87c.71.38 1.26.7 1.7 1a32.7 32.7 0 001.21-3.51c3.71-12.89-.53-27.54-9.79-39.67C93.25 33.81 106 57.05 100.66 76.51c-.14.53-.29 1-.45 1.55l.19.22c10.59 12.63 7.68 26 6.35 23.5C101 91 90.37 94.33 85 96.5z"
      fill="currentColor"
      transform="scale(0.125)"
    />
  ),
  ruby: (
    <>
      <path d="M4.8 3.6h6.4l2.6 3L8 13.4 2.2 6.6l2.6-3Z" fill="currentColor" />
      <path d="M4.8 3.6h6.4l1.2 3H3.6l1.2-3Z" fill="#fff" fillOpacity=".22" />
      <path d="M2.2 6.6h5.8L8 13.4 2.2 6.6Z" fill="#000" fillOpacity=".12" />
      <path d="M10 6.6h3.8L8 13.4l2-6.8Z" fill="#000" fillOpacity=".2" />
      <path
        d="M4.8 3.6 6 6.6 8 13.4l2-6.8 1.2-3M2.2 6.6h11.6"
        fill="none"
        stroke="#fff"
        strokeOpacity=".38"
        strokeWidth=".55"
        strokeLinejoin="round"
      />
    </>
  ),
  php: (
    <text
      x="8"
      y="10.2"
      textAnchor="middle"
      fontSize="7.9"
      letterSpacing="-0.5"
      fill="currentColor"
      className="file-icon__mark"
    >
      php
    </text>
  ),
  sql: (
    <>
      <ellipse cx="8" cy="4.1" rx="4.7" ry="1.9" fill="currentColor" />
      <path
        d="M3.3 4.1v7.2c0 1.1 2.1 2 4.7 2s4.7-.9 4.7-2V4.1M3.3 7.7c0 1.1 2.1 2 4.7 2s4.7-.9 4.7-2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </>
  ),
  code: (
    <path
      d="M5.7 4.3 2.5 8l3.2 3.7M10.3 4.3 13.5 8l-3.2 3.7M9.4 3.2 6.6 12.8"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  markdown: (
    <g fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.7 11.6V4.5h1.6L5.6 8l2.3-3.5h1.6v7.1" />
      <path d="M12.1 4.3v7.4m0 0-2-2m2 2 2-2" />
    </g>
  ),
  shell: (
    <path
      d="m3.6 4.2 3.4 3.8-3.4 3.8M8.9 11.8h3.8"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  image: (
    <>
      <rect
        x="1.8"
        y="2.3"
        width="12.4"
        height="11.4"
        rx="3.2"
        fill="currentColor"
        fillOpacity=".14"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <circle cx="10.6" cy="5.8" r="1.25" fill="currentColor" />
      <path
        d="M3.4 12.1 6.5 8.4l2.2 2.5 1.4-1.5 2.4 2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  plain: (
    <path
      d="M4.6 2.1h4.2l3 3v8.8c0 .5-.4.9-.9.9H4.6a.9.9 0 0 1-.9-.9V3c0-.5.4-.9.9-.9ZM8.8 2.1v3h3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  )
}

/**
 * The mark a file carries wherever it is listed.
 *
 * Frameless language marks, like an editor's own file tree: a brand square for
 * JS and TS, a wordmark where the word is the logo, and a drawn emblem for the
 * rest (Java's cup, Python's snake, Swift's bird, the Svelte S, the Kotlin K,
 * Ruby's gem). Each tone carries its own colour from the theme's file palette,
 * so the same mark reads on dark and light surfaces without a tile around it.
 */
export function FileIcon({
  name,
  size = 15,
  className
}: {
  name: string
  size?: number
  className?: string
}) {
  const tone = fileTone(name)
  return (
    <span
      className={`tree__icon file-icon${className ? ` ${className}` : ''}`}
      data-tone={tone}
      aria-hidden="true"
    >
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <g className="file-icon__glyph">{GLYPHS[tone]}</g>
      </svg>
    </span>
  )
}
