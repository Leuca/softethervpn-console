import * as React from "react";
import {
  Alert,
  Button,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
} from "@patternfly/react-core";
import { loadDemo } from "@app/consoleMode";

export function ResetDemo() {
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(false);
  const id = React.useId();
  const reset = async () => {
    setBusy(true);
    setError(false);
    try {
      (await loadDemo()).resetDemo();
      window.location.reload();
    } catch {
      setError(true);
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => {
          setError(false);
          setOpen(true);
        }}
      >
        Reset demo
      </Button>
      <Modal
        isOpen={open}
        variant={ModalVariant.small}
        onClose={() => !busy && setOpen(false)}
        elementToFocus="[data-cancel-demo-reset]"
        aria-labelledby={id}
        aria-describedby={id + "-body"}
      >
        <ModalHeader title="Reset demo?" titleIconVariant="warning" labelId={id} />
        <ModalBody id={id + "-body"}>
          {error && <Alert title="Could not reset the demo" variant="danger" isInline />}
          Discard changes to both sample servers in this tab? You will stay signed in.
        </ModalBody>
        <ModalFooter>
          <Button variant="danger" isDisabled={busy} isLoading={busy} onClick={reset}>
            Reset demo
          </Button>
          <Button
            variant="link"
            data-cancel-demo-reset
            isDisabled={busy}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
    </>
  );
}
