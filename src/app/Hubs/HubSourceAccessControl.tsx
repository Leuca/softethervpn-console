import * as React from "react";
import { useEditorDismiss } from "@app/managed/pendingDrafts";
import {
  Alert,
  Bullseye,
  Button,
  EmptyState,
  EmptyStateBody,
  Flex,
  Form,
  FormGroup,
  FormSelect,
  FormSelectOption,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  Radio,
  Spinner,
  TextInput,
} from "@patternfly/react-core";
import { ActionsColumn, Tbody, Td, Th, Thead, Tr } from "@patternfly/react-table";
import { ScrollableTable } from "@app/components/ScrollableTable";
import { PlusCircleIcon } from "@patternfly/react-icons";
import * as VPN from "vpnrpc/dist/vpnrpc";
import { useServer } from "@app/ServerContext";
import { capBool } from "@app/utils/caps";
import { api } from "@app/utils/vpnrpc_settings";

type RuleDraft = {
  id: number | null;
  action: "allow" | "deny";
  priority: string;
  ipVersion: "ipv4" | "ipv6";
  masked: boolean;
  ipAddress: string;
  subnetMask: string;
};

const ZERO4 = "0.0.0.0";
const FULL4 = "255.255.255.255";
const MAX_PRIORITY = 0xffffffff;

const parseInteger = (value: string): number | null => {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return null;
  }
  return Number(text);
};

const parseIpv4 = (value: string): number[] | null => {
  const parts = value.trim().split(".");
  if (parts.length !== 4) {
    return null;
  }
  const bytes = parts.map((part) => parseInteger(part));
  if (bytes.some((part) => part === null || part < 0 || part > 255)) {
    return null;
  }
  return bytes as number[];
};

const isIpv4 = (value: string): boolean => parseIpv4(value) !== null;

const parseIpv4Tail = (value: string): number[] | null => {
  const bytes = parseIpv4(value);
  if (!bytes) {
    return null;
  }
  return [(bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]];
};

const parseIpv6Part = (value: string): number[] | null => {
  if (value === "") {
    return [];
  }
  const pieces = value.split(":");
  const groups: number[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece.includes(".")) {
      if (i !== pieces.length - 1) {
        return null;
      }
      const tail = parseIpv4Tail(piece);
      if (!tail) {
        return null;
      }
      groups.push(...tail);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) {
      return null;
    }
    groups.push(parseInt(piece, 16));
  }
  return groups;
};

const isIpv6 = (value: string): boolean => {
  const text = value.trim();
  if (!text) {
    return false;
  }
  const split = text.split("::");
  if (split.length > 2) {
    return false;
  }
  const head = parseIpv6Part(split[0]);
  const tail = split.length === 2 ? parseIpv6Part(split[1]) : [];
  if (!head || !tail) {
    return false;
  }
  const missing = 8 - head.length - tail.length;
  return (split.length === 1 && missing === 0) || (split.length === 2 && missing >= 1);
};

const isIpv6Mask = (value: string): boolean => {
  const text = value.trim();
  if (text.startsWith("/")) {
    const prefix = parseInteger(text.slice(1));
    return prefix !== null && prefix >= 0 && prefix <= 128;
  }
  return isIpv6(text);
};

const ipv6MaskFromPrefix = (prefix: number): string => {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < prefix; i++) {
    bytes[Math.floor(i / 8)] |= 1 << (7 - (i % 8));
  }
  const groups: string[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  }
  return groups.join(":");
};

const normalizeSubnetMask = (draft: RuleDraft): string => {
  if (!draft.masked) {
    return draft.ipVersion === "ipv4" ? FULL4 : "";
  }
  const mask = draft.subnetMask.trim();
  if (draft.ipVersion === "ipv6" && mask.startsWith("/")) {
    return ipv6MaskFromPrefix(Number(mask.slice(1)));
  }
  return mask;
};

const canChangeAccessControl = (user: string, adminOptions: VPN.VpnAdminOption[]): boolean =>
  user === "Administrator" ||
  !adminOptions.some(
    (option) =>
      option.Name_str.toLowerCase() === "no_change_access_control_list" && option.Value_u32 !== 0,
  );

interface HubSourceAccessControlProps {
  hub: string;
  trigger?: (open: () => void) => React.ReactNode;
}

const ruleAddress = (rule: VPN.VpnAc): string =>
  rule.Masked_bool ? `${rule.IpAddress_ip}/${rule.SubnetMask_ip}` : rule.IpAddress_ip;

const sortRules = (rules: VPN.VpnAc[]): VPN.VpnAc[] =>
  [...rules].sort(
    (a, b) => a.Priority_u32 - b.Priority_u32 || Number(a.Deny_bool) - Number(b.Deny_bool),
  );

const normalizeRules = (rules: VPN.VpnAc[]): VPN.VpnAc[] =>
  sortRules(rules).map((rule, index) => new VPN.VpnAc({ ...rule, Id_u32: index + 1 }));

// Positional IDs and the unused subnet mask on single-address rules are not edits.
const policyKey = (rules: VPN.VpnAc[]) =>
  JSON.stringify(rules.map((r) => [r.Priority_u32, r.Deny_bool, ruleAddress(r)]));

const defaultDraft = (rules: VPN.VpnAc[]): RuleDraft => ({
  id: null,
  action: "allow",
  priority: String(Math.min(MAX_PRIORITY, Math.max(0, ...rules.map((r) => r.Priority_u32)) + 100)),
  ipVersion: "ipv4",
  masked: false,
  ipAddress: "",
  subnetMask: "",
});

const draftFromRule = (rule: VPN.VpnAc): RuleDraft => ({
  id: rule.Id_u32,
  action: rule.Deny_bool ? "deny" : "allow",
  priority: String(rule.Priority_u32),
  ipVersion: rule.IpAddress_ip.includes(":") ? "ipv6" : "ipv4",
  masked: rule.Masked_bool,
  ipAddress: rule.IpAddress_ip,
  subnetMask: rule.Masked_bool ? rule.SubnetMask_ip : "",
});

const validateDraft = (draft: RuleDraft): string[] => {
  const errors: string[] = [];
  const priority = parseInteger(draft.priority);
  if (priority === null || priority < 1 || priority > MAX_PRIORITY) {
    errors.push(`Priority must be between 1 and ${MAX_PRIORITY}.`);
  }
  if (draft.ipVersion === "ipv4") {
    if (!isIpv4(draft.ipAddress)) {
      errors.push("Enter a valid IPv4 address.");
    } else if (!draft.masked && (draft.ipAddress === ZERO4 || draft.ipAddress === FULL4)) {
      errors.push("A single IPv4 address cannot be 0.0.0.0 or 255.255.255.255.");
    } else if (draft.masked && draft.ipAddress === FULL4) {
      errors.push("A masked IPv4 address cannot be 255.255.255.255.");
    }
    if (draft.masked && !isIpv4(draft.subnetMask)) {
      errors.push("Enter a valid IPv4 subnet mask.");
    }
  } else {
    if (!isIpv6(draft.ipAddress)) {
      errors.push("Enter a valid IPv6 address.");
    }
    if (draft.masked && !isIpv6Mask(draft.subnetMask)) {
      errors.push("Enter a valid IPv6 mask or prefix.");
    }
  }
  return errors;
};

const ruleFromDraft = (draft: RuleDraft): VPN.VpnAc =>
  new VPN.VpnAc({
    Id_u32: draft.id ?? 0,
    Priority_u32: Number(draft.priority),
    Deny_bool: draft.action === "deny",
    Masked_bool: draft.masked,
    IpAddress_ip: draft.ipAddress.trim(),
    SubnetMask_ip: normalizeSubnetMask(draft),
  });

const HubSourceAccessControl: React.FunctionComponent<HubSourceAccessControlProps> = ({
  hub,
  trigger,
}) => {
  const { capsList, user } = useServer();
  const supportsIpv6 = capBool(capsList, "b_support_ipv6_ac");
  const [open, setOpen] = React.useState(false);
  const [rules, setRules] = React.useState<VPN.VpnAc[] | null>(null);
  const [adminOptions, setAdminOptions] = React.useState<VPN.VpnAdminOption[]>([]);
  const [draft, setDraft] = React.useState<RuleDraft | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [baseline, setBaseline] = React.useState({ policy: "", revision: "" });
  const [stale, setStale] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    let active = true;
    setDraft(null);
    setPendingDelete(null);
    setError(null);
    setStale(false);
    Promise.all([
      api.GetAcList(new VPN.VpnRpcAcList({ HubName_str: hub })),
      api.GetHubAdminOptions(new VPN.VpnRpcAdminOption({ HubName_str: hub })),
    ])
      .then(([current, admin]) => {
        if (!active) return;
        const snapshot = normalizeRules(current.ACList ?? []);
        const token = (current as VPN.VpnRpcAcList & { AclRevision_str?: string }).AclRevision_str;
        setBaseline({ policy: policyKey(snapshot), revision: token ?? "" });
        setRules(snapshot);
        setAdminOptions(admin.AdminOptionList ?? []);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [hub, open]);

  const canChange = canChangeAccessControl(user, adminOptions);
  const editable = canChange && !!baseline.revision && !saving && !stale;
  const currentPolicy = rules === null ? null : policyKey(rules);
  const canSave = editable && currentPolicy !== null && currentPolicy !== baseline.policy;
  const isLoading = rules === null && error === null;
  const validation = draft ? validateDraft(draft) : [];

  const setDraftField = (patch: Partial<RuleDraft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const saveDraft = () => {
    if (!draft || !rules || validation.length > 0) {
      return;
    }
    const next = ruleFromDraft(draft);
    setRules(
      normalizeRules(
        draft.id === null
          ? [...rules, next]
          : rules.map((rule) => (rule.Id_u32 === draft.id ? next : rule)),
      ),
    );
    setDraft(null);
  };

  const deleteRule = () => {
    if (pendingDelete === null || !rules) {
      return;
    }
    setRules(normalizeRules(rules.filter((rule) => rule.Id_u32 !== pendingDelete)));
    setPendingDelete(null);
  };

  const openEditor = () => {
    setRules(null);
    setOpen(true);
  };
  const dismissEditor = useEditorDismiss(open && rules !== null, currentPolicy, () =>
    setOpen(false),
  );

  const save = () => {
    if (!canSave || rules === null) {
      return;
    }
    setSaving(true);
    setError(null);
    api
      .CallAsync("SetAcListIfCurrent", {
        HubName_str: hub,
        ACList: rules,
        NumItem_u32: rules.length,
        AclRevision_str: baseline.revision,
      })
      .then(() => {
        setSaving(false);
        setOpen(false);
      })
      .catch((e) => {
        if (Number(e?.Error?.code) === 29) {
          setStale(true);
          setError(
            "The server rules changed. Your edits are still here. Close and reopen the editor to load the current rules before reapplying your changes.",
          );
        } else setError(String(e));
        setSaving(false);
      });
  };

  const dismissDraft = useEditorDismiss(draft !== null, draft, () => setDraft(null));

  return (
    <>
      {trigger ? (
        trigger(openEditor)
      ) : (
        <Button variant="secondary" onClick={openEditor}>
          Source IP Access Control
        </Button>
      )}

      <Modal
        variant={ModalVariant.large}
        isOpen={open && draft === null && pendingDelete === null}
        onClose={() => {
          if (!saving) dismissEditor();
        }}
        aria-label="Source IP Access Control"
      >
        <ModalHeader title="Source IP Access Control" />
        <ModalBody>
          <Flex direction={{ default: "column" }} gap={{ default: "gapMd" }}>
            <Flex justifyContent={{ default: "justifyContentSpaceBetween" }}>
              <Button
                variant="secondary"
                icon={<PlusCircleIcon />}
                onClick={() => rules && setDraft(defaultDraft(rules))}
                isDisabled={rules === null || !editable}
              >
                Add rule
              </Button>
            </Flex>

            {error && (
              <Alert
                variant="danger"
                title="Could not load or save source IP access control"
                isInline
              >
                {error}
              </Alert>
            )}
            {(!canChange || !baseline.revision) && rules !== null && (
              <Alert variant="info" title="Rules are read-only" isInline>
                {!canChange
                  ? "This connection cannot modify source IP access control rules."
                  : "Upgrade the VPN server to edit source IP rules without overwriting another administrator's changes."}
              </Alert>
            )}

            {isLoading ? (
              <Bullseye>
                <Spinner size="xl" aria-label="Loading source IP access control" />
              </Bullseye>
            ) : rules !== null && rules.length === 0 ? (
              <EmptyState titleText="No source IP access control rules" headingLevel="h2">
                <EmptyStateBody>
                  With no rules, connections are allowed unless another server setting rejects them.
                </EmptyStateBody>
              </EmptyState>
            ) : rules !== null ? (
              <ScrollableTable
                aria-label="Source IP Access Control"
                variant="compact"
                gridBreakPoint="grid-md"
              >
                <Thead>
                  <Tr>
                    <Th width={10}>ID</Th>
                    <Th width={15}>Priority</Th>
                    <Th width={15}>Action</Th>
                    <Th>Source IP</Th>
                    <Th screenReaderText="Actions" />
                  </Tr>
                </Thead>
                <Tbody>
                  {rules.map((rule) => (
                    <Tr key={rule.Id_u32}>
                      <Td dataLabel="ID">{rule.Id_u32}</Td>
                      <Td dataLabel="Priority">{rule.Priority_u32}</Td>
                      <Td dataLabel="Action">{rule.Deny_bool ? "Deny" : "Allow"}</Td>
                      <Td dataLabel="Source IP" modifier="breakWord">
                        {ruleAddress(rule)}
                      </Td>
                      <Td isActionCell>
                        <ActionsColumn
                          isDisabled={!editable}
                          items={[
                            {
                              title: "Edit",
                              onClick: () => setDraft(draftFromRule(rule)),
                              isDisabled: !editable,
                            },
                            {
                              title: "Delete",
                              onClick: () => setPendingDelete(rule.Id_u32),
                              isDisabled: !editable,
                            },
                          ]}
                        />
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </ScrollableTable>
            ) : null}
          </Flex>
        </ModalBody>
        <ModalFooter>
          <Button variant="primary" onClick={save} isDisabled={!canSave} isLoading={saving}>
            Save rules
          </Button>
          <Button variant="link" onClick={dismissEditor} isDisabled={saving}>
            Close
          </Button>
        </ModalFooter>
      </Modal>

      <Modal
        variant={ModalVariant.medium}
        isOpen={draft !== null}
        onClose={dismissDraft}
        aria-label="Source IP rule"
      >
        <ModalHeader
          title={draft?.id === null ? "Add source IP rule" : `Edit source IP rule #${draft?.id}`}
        />
        <ModalBody>
          {draft && (
            <Form>
              {validation.length > 0 && (
                <Alert variant="danger" title="Rule is incomplete" isInline>
                  {validation.join(" ")}
                </Alert>
              )}
              <FormGroup label="Action" fieldId="source-ac-action">
                <FormSelect
                  id="source-ac-action"
                  value={draft.action}
                  onChange={(_event, value) =>
                    setDraftField({ action: value as RuleDraft["action"] })
                  }
                  aria-label="Action"
                >
                  <FormSelectOption value="allow" label="Allow" />
                  <FormSelectOption value="deny" label="Deny" />
                </FormSelect>
              </FormGroup>
              <FormGroup label="Priority" fieldId="source-ac-priority">
                <TextInput
                  type="number"
                  min={1}
                  max={MAX_PRIORITY}
                  id="source-ac-priority"
                  value={draft.priority}
                  onChange={(_event, value) => setDraftField({ priority: value })}
                  aria-label="Priority"
                />
              </FormGroup>
              <FormGroup label="IP version" fieldId="source-ac-ipv4">
                <Radio
                  id="source-ac-ipv4"
                  name="source-ac-ip-version"
                  label="IPv4"
                  isChecked={draft.ipVersion === "ipv4"}
                  onChange={() =>
                    setDraftField({ ipVersion: "ipv4", ipAddress: "", subnetMask: "" })
                  }
                />
                <Radio
                  id="source-ac-ipv6"
                  name="source-ac-ip-version"
                  label="IPv6"
                  isChecked={draft.ipVersion === "ipv6"}
                  isDisabled={!supportsIpv6}
                  onChange={() =>
                    setDraftField({ ipVersion: "ipv6", ipAddress: "", subnetMask: "" })
                  }
                />
              </FormGroup>
              <FormGroup label="Match" fieldId="source-ac-single">
                <Radio
                  id="source-ac-single"
                  name="source-ac-match"
                  label="Single address"
                  isChecked={!draft.masked}
                  onChange={() => setDraftField({ masked: false, subnetMask: "" })}
                />
                <Radio
                  id="source-ac-masked"
                  name="source-ac-match"
                  label="Subnet"
                  isChecked={draft.masked}
                  onChange={() => setDraftField({ masked: true })}
                />
              </FormGroup>
              <FormGroup label="IP address" fieldId="source-ac-ip">
                <TextInput
                  id="source-ac-ip"
                  value={draft.ipAddress}
                  onChange={(_event, value) => setDraftField({ ipAddress: value })}
                  aria-label="IP address"
                  placeholder={draft.ipVersion === "ipv4" ? "192.0.2.10" : "2001:db8::1"}
                />
              </FormGroup>
              {draft.masked && (
                <FormGroup label="Subnet mask" fieldId="source-ac-mask">
                  <TextInput
                    id="source-ac-mask"
                    value={draft.subnetMask}
                    onChange={(_event, value) => setDraftField({ subnetMask: value })}
                    aria-label="Subnet mask"
                    placeholder={draft.ipVersion === "ipv4" ? "255.255.255.0" : "/64"}
                  />
                </FormGroup>
              )}
            </Form>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="primary" onClick={saveDraft} isDisabled={validation.length > 0}>
            {draft?.id === null ? "Add rule" : "Save rule"}
          </Button>
          <Button variant="link" onClick={dismissDraft}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>

      <Modal
        variant={ModalVariant.small}
        isOpen={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        aria-label="Delete source IP rule"
      >
        <ModalHeader title="Delete source IP rule" titleIconVariant="warning" />
        <ModalBody>Delete source IP access control rule #{pendingDelete}?</ModalBody>
        <ModalFooter>
          <Button variant="danger" onClick={deleteRule}>
            Delete
          </Button>
          <Button variant="link" onClick={() => setPendingDelete(null)}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
    </>
  );
};

export { HubSourceAccessControl };
