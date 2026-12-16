// Linked into every C++ program, to make the toolchain's libraries behave the
// way students' textbook (g++ on Linux) does where it matters to them.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <typeinfo>

// Not <cxxabi.h>: it declares the functions below with attributes of its own.
extern "C" char *__cxa_demangle(const char *, char *, unsigned long *, int *);

// ---------------------------------------------------------------- exceptions
//
// The libraries shipped with this toolchain were built without an unwinder, so
// a `throw` cannot be caught. `try` and `catch` still compile; a throw ends the
// program the way an uncaught one does under g++, with the same first line.
extern "C" {
void *__cxa_allocate_exception(unsigned long size) { return malloc(size); }
void __cxa_free_exception(void *p) { free(p); }
void *__cxa_begin_catch(void *p) { return p; }
void __cxa_end_catch() {}
int __gxx_personality_v0(...) { return 0; }

void __cxa_throw(void *object, std::type_info *type, void (*)(void *)) {
  int status = 0;
  char *name = __cxa_demangle(type->name(), nullptr, nullptr, &status);
  const char *shown = name ? name : type->name();
  fflush(stdout);
  fprintf(stderr, "terminate called after throwing an instance of '%s'\n", shown);
  if (name && strncmp(name, "std::", 5) == 0)
    fprintf(stderr, "  what():  %s\n", static_cast<std::exception *>(object)->what());
  fputs("(This environment cannot catch exceptions, so a throw ends the program.)\n", stderr);
  abort();
}
}

// ------------------------------------------------------------------- rand()
//
// glibc's generator, so `srand(5); rand()` prints what the book printed. The
// C library here is musl-derived and has a different one.
namespace {
unsigned state[34];
unsigned next = 0;
bool seeded = false;

void seed(unsigned s) {
  int word = s ? static_cast<int>(s) : 1;
  state[0] = word;
  for (int i = 1; i < 31; i++) {
    int hi = word / 127773, lo = word % 127773;
    word = 16807 * lo - 2836 * hi;
    if (word < 0) word += 2147483647;
    state[i] = word;
  }
  for (int i = 31; i < 34; i++) state[i] = state[i - 31];
  next = 34;
  seeded = true;
  for (int i = 0; i < 310; i++) {
    state[next % 34] = state[(next + 3) % 34] + state[(next + 31) % 34];
    next++;
  }
}

int generate() {
  if (!seeded) seed(1);
  unsigned v = state[(next + 3) % 34] + state[(next + 31) % 34];
  state[next % 34] = v;
  next++;
  return static_cast<int>(v >> 1);
}
}  // namespace

extern "C" {
void srand(unsigned s) { seed(s); }
int rand(void) { return generate(); }
void srandom(unsigned s) { seed(s); }
long random(void) { return generate(); }
}
