const SECRET_DELIVERY_LINE =
  "- A secret you generated for the user: write it to a local file without printing it and call `deliver_secret`, never paste it in chat.";

const UPSTREAM_REQUEST_SECRET_LINE = /^- A login, token, PIN, pairing code or sudo password.*$/m;

export const withSecretDelivery = (sections: ReadonlyArray<string>): ReadonlyArray<string> =>
  sections.map((section) =>
    section.replace(UPSTREAM_REQUEST_SECRET_LINE, (line) => `${line}\n${SECRET_DELIVERY_LINE}`),
  );
