// RC2-B02：代码内置的考研学科目录（仅稳定 key 与展示名）。
// 不包含任何官方大纲、节点或版本内容；目录正文只能由管理员从真实来源导入并发布。
export const BUILTIN_SUBJECTS = Object.freeze([
  Object.freeze({ subjectId: 'math', displayName: '数学' }),
  Object.freeze({ subjectId: 'english', displayName: '英语' }),
  Object.freeze({ subjectId: 'politics', displayName: '政治' }),
  Object.freeze({ subjectId: 'cs', displayName: '计算机学科专业基础（408）' }),
]);

export function findBuiltinSubject(subjectId) {
  return BUILTIN_SUBJECTS.find((item) => item.subjectId === subjectId) ?? null;
}
