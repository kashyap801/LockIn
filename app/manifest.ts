// PWA web app manifest.

import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Lock In",
    short_name: "Lock In",
    start_url: "/",
    display: "standalone",
  };
}
