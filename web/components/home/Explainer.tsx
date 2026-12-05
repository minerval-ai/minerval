"use client";

import { useState } from "react";
import styles from "./home.module.css";

// The explainer video on the public home page: about four minutes following
// one real mandate, the assessment of Google DeepMind's Gemini 4 Argon safety
// report, from the funder's first message to the safety cases' verdicts. It
// is hosted on YouTube, not in this repository. Until a reader presses play,
// the page shows a still frame served from here and loads nothing from
// YouTube; the player then comes from youtube-nocookie.com.
//
// The figures in it are as the graph stood when it was recorded. The note
// under it says so and links to the mandate, where they are live.

const VIDEO_ID = "tOrkFoO0ONo";
const MANDATE_HREF = "/mandates/c91f6a58-2184-460a-acda-bf6ddfd6470a";
const TITLE = "How Minerval checked the Gemini 4 Argon safety report";

export function Explainer() {
  const [playing, setPlaying] = useState(false);

  return (
    <figure className={styles.explainer}>
      <div className={styles.explainerFrame}>
        {playing ? (
          <iframe
            src={`https://www.youtube-nocookie.com/embed/${VIDEO_ID}?autoplay=1&rel=0`}
            title={TITLE}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
          />
        ) : (
          <button
            type="button"
            className={styles.explainerPoster}
            onClick={() => setPlaying(true)}
            aria-label={`Play the video: ${TITLE} (4 min 22 s)`}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/home/explainer-poster.jpg" alt="" width={1280} height={720} />
            <span className={styles.explainerPlay} aria-hidden="true">
              ▶ Watch · 4:22
            </span>
          </button>
        )}
      </div>
      <figcaption className={styles.explainerNote}>
        One mandate, start to finish: the Gemini 4 Argon safety report, from the funder&rsquo;s
        first message to the safety cases&rsquo; verdicts. Recorded on 4 December 2026; the
        claims in it are live and may have moved since.{" "}
        <a href={MANDATE_HREF}>See the mandate as it stands →</a>
      </figcaption>
    </figure>
  );
}
