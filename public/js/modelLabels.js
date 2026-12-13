export function modelName(models, id) {
  if (!id || id === 'newest-sonnet') return '';
  const model = models?.find(item => item.id === id);
  const name = model?.display_name || model?.name;
  if (name && name !== id && name !== id.split('/').at(-1)) return name;
  return id.split('/').at(-1)
    .replace(/^claude-(\w+)-(\d+)-(\d+)(?:-\d{8})?$/, 'claude-$1-$2.$3')
    .replace(/^gpt-/, 'GPT-').replace(/(?<!GPT)[-_]/g, ' ')
    .replace(/\b[a-z]/g, c => c.toUpperCase());
}

export function modelLabel(name, claudeChoice) {
  if (claudeChoice && claudeChoice !== 'newest-sonnet') return name ? `Default (${name})` : 'Default';
  const label = claudeChoice === 'newest-sonnet' ? 'Newest Sonnet' : 'Automatic';
  return name ? `${label} (now ${name})` : label;
}
