const SECRET_DELIVERY_LINE =
  "- Generated secret: in full-access, non-plan mode, write to a file without printing and call `deliver_secret`; never paste in chat.";

const UPSTREAM_REQUEST_SECRET_LINE = /^- A login, token, PIN, pairing code or sudo password.*$/m;

export const withSecretDelivery = (
  sections: ReadonlyArray<string>,
  enabled = true,
): ReadonlyArray<string> =>
  enabled
    ? sections.map((section) =>
        section.replace(UPSTREAM_REQUEST_SECRET_LINE, (line) => `${line}\n${SECRET_DELIVERY_LINE}`),
      )
    : sections;
