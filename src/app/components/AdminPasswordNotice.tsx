import * as React from "react";
import { Alert } from "@patternfly/react-core";

export const AdminPasswordNotice = () => (
  <Alert variant="warning" title="Secure connection required" isInline>
    Open the console over HTTPS before entering an administrator password.
  </Alert>
);
