<!--
  @component
  A form drawn from a JSON schema (`@sjsf/form`, daisyUI theme), validated
  with ajv. Its own submit button (labelled `submit`) hands the value to
  `onSubmit` once it is valid; nothing is sent anywhere from here.

  THE COMPAT RESOLVER, so a field that is a choice reads as one: a `oneOf`
  of one-value schemas (the tutor settings' "Not set" / "Never" / "Offer
  each change") is a select under the field's own title, rather than the
  basic resolver's untitled "which alternative" picker; and an array of an
  `enum` (the thinking levels) is a row of checkboxes, not "Add item".
-->
<script lang="ts" generics="T extends Partial<unknown> | undefined">
  import { createForm, BasicForm, type Schema } from "@sjsf/form";
  import { resolver } from "@sjsf/form/resolvers/compat";
  import "@sjsf/form/fields/extra-fields/enum-include";
  import "@sjsf/form/fields/extra-fields/multi-enum-include";
  import "@sjsf/daisyui5-theme/extra-widgets/checkboxes-include";
  import { translation } from "@sjsf/form/translations/en";
  import { theme } from "@sjsf/daisyui5-theme";
  import { createFormValidator } from "@sjsf/ajv8-validator";

  type Props = {
    /** The JSON schema the form is drawn from. Read once, as the form is made. */
    schema: Schema;
    /** What the form starts with. Read once, as the form is made. */
    initialValue: T;
    /** Handed the form's value when it is submitted and valid. */
    onSubmit: (value: T) => void;
    /** The submit button's text. Read once, as the form is made. */
    submit?: string;
  };

  let { schema, initialValue, onSubmit, submit = "Submit" }: Props = $props();

  /** The library's English, with our submit label. */
  const labelled = ((label, params) =>
    label === "submit" ? submit : translation(label, params)) as typeof translation;

  const validator = createFormValidator();

  const form = createForm({
    theme,
    schema,
    resolver,
    initialValue,
    validator,
    translation: labelled,
    onSubmit,
  });
</script>

<BasicForm {form} />
