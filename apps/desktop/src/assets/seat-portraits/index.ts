type PortraitId = "detective" | "doctor" | "journalist" | "scholar" | "police" | "occultist" | "explorer" | "artist" | "traveler";
const subjects: Record<PortraitId, { label: string; match: RegExp; tint: string; attire: string; emblem: string }> = {
  detective: {
    label: "私家侦探", match: /侦探|私探|detective|private eye/i, tint: "#725238",
    attire: '<path d="M83 105q-1-20 11-29l31 4 13-6q14 6 16 23l4 10-47 10Z"/><path d="M64 103q33 4 70-6 28-3 49 6-29 19-79 17-27-1-40-10Z"/><path d="M79 151l27 22-19 31-24-38m86-16-22 24 19 26 22-34" fill="#4a2e20" stroke="#bd8456"/>',
    emblem: '<circle cx="33" cy="35" r="13"/><path d="m43 45 15 16m-31-28 6-5"/>',
  },
  doctor: {
    label: "医生 / 法医", match: /医生|法医|医师|军医|外科|护士|急救|doctor|physician|medicine|surgeon|nurse|coroner|medic/i, tint: "#787266",
    attire: '<path d="m58 177 33-18 19 31-9 36H53Zm113 0-33-18-17 31 8 36h48Z" fill="#c6a982"/><path d="M87 168v17a14 14 0 0 0 28 0v-9m-14 23v8q4 14 23 13l17-7" fill="none" stroke="#332920" stroke-width="3"/><circle cx="141" cy="213" r="5" fill="#d8b886"/><g fill="none" stroke="#d1a56e" stroke-width="2"><circle cx="103" cy="126" r="9"/><circle cx="130" cy="126" r="9"/><path d="M112 124q4-4 9 0"/></g>',
    emblem: '<path d="M22 24v13a10 10 0 0 0 20 0V24m-10 22v7a8 8 0 0 0 16 0v-6"/><circle cx="48" cy="44" r="4"/>',
  },
  journalist: {
    label: "报社记者", match: /记者|摄影|编辑|reporter|journalist|press|photographer/i, tint: "#856341",
    attire: '<path d="M82 105q-6-16 11-23 16-9 42-4 19 3 23 22l-31 7Z"/><path d="M120 103q25-9 47 1-9 10-38 11l-25-7Z" fill="#6d4a34" stroke="#b58250"/><path d="m101 85 5 19m11-24 7 19m12-17 9 13" fill="none" stroke="#a9865d"/><path d="M73 175l22 46m61-48-20 49" fill="none" stroke="#9f774f" stroke-width="5"/>',
    emblem: '<path d="M18 31h29v20H18Zm4 0 3-6h10l3 6m8 5 8-4v18l-8-4"/><circle cx="32" cy="41" r="6"/>',
  },
  scholar: {
    label: "古籍学者", match: /学者|教授|图书|考古|古籍|历史|学术|scholar|professor|academic|librarian|archaeolog|historian/i, tint: "#66604a",
    attire: '<path d="M85 112q-11-28 11-33 29-10 47 10 10 11 6 27l-11 10-2-21q-29 0-34-13l-9 26Z" fill="#746351"/><path d="M90 164 74 185l32 33 8-31Zm49-1 16 22-31 33-9-31Z" fill="#583e33" stroke="#b28761"/><circle cx="128" cy="126" r="10" fill="none" stroke="#dab579" stroke-width="2"/><path d="M137 131q-5 22 10 39" fill="none" stroke="#c29964"/><path d="m111 180 5-14 6 14-6 13Z" fill="#b1855b"/>',
    emblem: '<path d="M16 48V28q14-5 22 5 8-10 21-5v20q-12-4-21 5-10-9-22-5Zm22-15v20m-16-16 10 3m11 0 10-3"/>',
  },
  police: {
    label: "巡警 / 警探", match: /巡警|警察|警探|警官|执法|police|constable|sheriff|patrol/i, tint: "#54575b",
    attire: '<path d="m80 100 3-18 31-12 37 11 6 20q-37 8-77-1Z"/><path d="M79 100q41 5 78 1-9 16-42 15-20-1-36-16Z" fill="#4f4135"/><path d="m116 80 7 3-1 8-6 5-6-5-1-8Z" fill="#d2a05d"/><path d="m65 178 33-14 15 17 22-17 33 15m-84 32 7-12 7 12-7 7Z" fill="none" stroke="#bc956c" stroke-width="2"/>',
    emblem: '<path d="m37 23 16 7-3 15q-3 9-13 14-10-5-13-14l-3-15Z"/><path d="m37 31 3 7 7 1-6 5 1 7-5-4-6 4 2-7-6-5 7-1Z"/>',
  },
  occultist: {
    label: "神秘学家", match: /神秘|占星|灵媒|秘术|occult|mystic|medium|astrolog/i, tint: "#63504b",
    attire: '<path d="M83 146q-18-56 27-75 46 6 49 71l11 61-26-43 3-40-27-31-28 31 2 35-28 34Z" fill="#322228" stroke="#a57558"/><path d="M76 180q42 29 79 0l-12 40H91Z" fill="#54343b"/><circle cx="116" cy="201" r="9" fill="none" stroke="#d6a568"/><path d="m116 194 5 11-10-4 10-1-9 7Z" stroke="#d6a568" fill="none"/>',
    emblem: '<circle cx="37" cy="39" r="17"/><path d="M37 19v40M17 39h40m-31-11 22 22m0-22L26 50"/><circle cx="37" cy="39" r="8"/>',
  },
  explorer: {
    label: "探险家 / 军官", match: /探险|军官|军人|士兵|猎人|向导|explor|soldier|military|officer|hunter/i, tint: "#756b45",
    attire: '<path d="M80 103q7-32 34-31 29-2 42 26-42 9-76 5Z"/><path d="M67 101q54-8 103-1 10 7-4 11-50 8-98-2-8-3-1-8Z" fill="#785840" stroke="#c29767"/><path d="M73 166q51 27 88-3l9 18-23 34-8-26-52 17Z" fill="#95724f"/><path d="m85 211 68-31" stroke="#4c372b" stroke-width="5"/>',
    emblem: '<circle cx="38" cy="42" r="16"/><path d="m44 32-3 14-12 7 4-14Zm-12-8 6-5 5 5"/>',
  },
  artist: {
    label: "艺术家 / 名流", match: /艺术|画家|作家|名流|歌手|演员|音乐|artist|painter|musician|actress|actor|socialite|flapper|writer/i, tint: "#865856",
    attire: '<path d="M77 116q-2-32 22-40 38-12 58 21l-2 23-15-13-47 12Z" fill="#5e3c40"/><path d="M88 107q28-12 65-7l2 8q-31-4-66 10Z" fill="#c29469"/><path d="M147 101q-5-33 24-43-2 23-18 43m-14-3q-11-27-2-39 13 17 7 39" fill="#b58c68" stroke="#6e4947"/><path d="M93 162q22 32 47-1m-53 7q26 48 59 0" fill="none" stroke="#d6b58a" stroke-width="3" stroke-dasharray="1 5"/>',
    emblem: '<path d="M19 47q0-18 20-21 17-2 17 8 0 7-11 6-7-1-5 6 3 11-7 11-13 0-14-10Zm18 2 18-27m-1 2 4-10"/><circle cx="28" cy="43" r="1"/><circle cx="34" cy="35" r="1"/>',
  },
  traveler: {
    label: "时空旅者", match: /旅者|旅人|travell?er/i, tint: "#69574d",
    attire: '<path d="M85 107q0-33 31-32 31 1 34 31l-10 14-8-19-24 6-11-7-5 18Z"/><path d="m71 210 7-51 21 7 16 52Zm89 0-8-51-21 6-16 53Z" fill="#72513e" stroke="#ad855d"/><path d="M112 194q0 18 26 19" fill="none" stroke="#c69e66" stroke-width="2"/><circle cx="143" cy="211" r="6" fill="#ba8f5a"/>',
    emblem: '<circle cx="36" cy="43" r="16"/><path d="M31 27v-5h10v5m-5 6v11l7 4m3-24q13-3 14 12"/>',
  },
};

function drawPortrait(id: PortraitId, seed = "") {
  const { tint, attire, emblem } = subjects[id];
  const ray = 18 + Array.from(seed).reduce((sum, char) => (sum + char.charCodeAt(0)) % 13, 0);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 230 230">
    <defs>
      <radialGradient id="paper" cx=".48" cy=".36" r=".68"><stop stop-color="#e3c694"/><stop offset=".64" stop-color="${tint}"/><stop offset="1" stop-color="#1b1618"/></radialGradient>
      <linearGradient id="skin" x1="0" x2="1" y1="0" y2=".2" gradientUnits="objectBoundingBox"><stop stop-color="#d7b88b"/><stop offset=".56" stop-color="#b08460"/><stop offset="1" stop-color="#674434"/></linearGradient>
      <pattern id="hatch" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M-1 1l4-4M-1 5l6-6m-2 6 2-2" stroke="#1b1315" opacity=".16" stroke-width=".65"/></pattern>
    </defs>
    <path fill="url(#paper)" d="M0 0h230v230H0z"/>
    <path fill="#1b1718" opacity=".34" d="M0 0h230v12L115 55 0 12Zm0 230v-20l115-27 115 27v20Z"/>
    <g stroke="#efd09b" opacity=".35" fill="none"><circle cx="115" cy="117" r="73"/><circle cx="115" cy="117" r="78"/><path d="m115 117-${ray} -91m${ray} 91 33-89m-33 89 90-39m-90 39-88-42m88 42v-96"/></g>
    <path d="M27 230q5-41 44-61l29-10 14 11 15-10 31 11q37 15 44 59Z" fill="#2b2020" stroke="#b3885b"/>
    <path d="m100 144-1 19 16 22 16-22-4-19Z" fill="url(#skin)"/>
    <path d="M89 108q8-20 27-22 27-1 31 25l-3 24-9 16-16 10-14-4-14-16-5-19Z" fill="url(#skin)" stroke="#684538"/>
    <path d="M98 119q9-4 15 0m12 0q7-4 13-2m-19 5-3 13 6 2m-13 8q9 3 18-2" fill="none" stroke="#56382d" stroke-width="1.7"/>
    <path d="M99 124h10m18-1h9m-24 27 9 1" stroke="#694739"/>
    <g fill="#342620">${attire}</g>
    <path d="M0 0h230v230H0z" fill="url(#hatch)"/>
    <path d="M8 30 30 8h170l22 22v170l-22 22H30L8 200Zm5 2 19-19h166l19 19v165l-19 20H32l-19-20Z" fill="none" stroke="#dfb776" opacity=".75"/>
    <path d="m115 7 8 7-8 7-8-7Zm0 202 8 7-8 7-8-7Z" fill="#d6ae75"/>
    <g transform="translate(8 10) scale(.76)"><circle cx="38" cy="41" r="27" fill="#2c2020" stroke="#d6ae75" stroke-width="2"/><g fill="none" stroke="#e0bc86" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${emblem}</g></g>
  </svg>`;
}

export function resolveVintagePortraitForSeat({ occupation, role, occupantKind, seed }: {
  occupation?: string;
  role?: string;
  occupantKind?: "human" | "ai" | "empty";
  seed?: string;
}): { id: PortraitId; label: string; dataUri: string } {
  const matched = occupation && (Object.keys(subjects) as PortraitId[]).find(id => subjects[id].match.test(occupation));
  const id: PortraitId = matched || (role === "keeper" && occupantKind !== "empty" ? "occultist" : "traveler");
  return { id, label: subjects[id].label, dataUri: `data:image/svg+xml;utf8,${encodeURIComponent(drawPortrait(id, seed))}` };
}
