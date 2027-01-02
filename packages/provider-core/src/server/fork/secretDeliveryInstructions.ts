const SECRET_DELIVERY_LINE =
  "- Generated secret: never paste in chat; in local full-access, non-plan mode only, write a file silently and call `deliver_secret`.";

const UPSTREAM_REQUEST_SECRET_LINE = /^- A login, token, PIN, pairing code or sudo password.*$/m;

export const withSecretDelivery = (sections: ReadonlyArray<string>): ReadonlyArray<string> =>
  sections.map((section) =>
    section.replace(UPSTREAM_REQUEST_SECRET_LINE, (line) => `${line}\n${SECRET_DELIVERY_LINE}`),
  );
