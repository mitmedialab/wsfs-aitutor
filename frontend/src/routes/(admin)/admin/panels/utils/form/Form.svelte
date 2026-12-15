<script lang="ts" generics="T extends Partial<unknown> | undefined">
  import { createForm, BasicForm, type Schema } from "@sjsf/form";
  import { resolver } from "@sjsf/form/resolvers/basic";
  import { translation } from "@sjsf/form/translations/en";
  import { theme } from "@sjsf/daisyui5-theme";
  import { createFormValidator } from "@sjsf/ajv8-validator";

  type Props = {
    schema: Schema;
    initialValue: T;
    onSubmit: (value: T) => void;
  };

  let { schema, initialValue, onSubmit }: Props = $props();

  const validator = createFormValidator();

  const form = createForm({
    theme,
    schema,
    resolver,
    initialValue,
    validator,
    translation,
    onSubmit,
  });
</script>

<BasicForm {form} />
