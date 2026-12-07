import * as React from "react";
import { useLocation } from "react-router-dom";
import { HubList } from "@app/Hubs/HubList";
import { HubDetail } from "@app/Hubs/HubDetail";
import { NotFound } from "@app/NotFound/NotFound";

// Mounted at both /hubs and /hubs/:hub: with a hub in the URL it shows that
// hub's management views, otherwise the list of hubs.
const Hubs: React.FunctionComponent = () => {
  // useParams also unescapes %2F after decoding, turning a literal %2F into a slash.
  const [, , encodedHub] = useLocation().pathname.split("/");
  if (!encodedHub) return <HubList />;
  try {
    return <HubDetail name={decodeURIComponent(encodedHub)} />;
  } catch {
    return <NotFound />;
  }
};

export { Hubs };
