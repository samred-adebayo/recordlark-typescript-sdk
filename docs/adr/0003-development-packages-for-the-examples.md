# 0003. Development packages for the examples

- Status: accepted
- Date: 2027-01-01

## Context

The package is about to be published, and developers will copy its examples for Express, NestJS and Next.js. An example that was never compiled or run goes stale unnoticed. Checking one needs the framework it is written for, and the package itself must have no runtime dependency.

## Decision

The Express and NestJS examples are compiled and run in the tests with the real frameworks, which are development dependencies of this repository only. The Next.js example uses only the standard `Request` and `Response`, so Next.js is not installed.

Each package has one reason:

- `express`: runs the Express example.
- `@types/express`: the types of Express, which has none of its own.
- `@nestjs/common` and `@nestjs/core`: the NestJS example is written with them.
- `@nestjs/platform-express`: the web server NestJS runs on.
- `reflect-metadata` and `rxjs`: NestJS needs both beside it. They are named here so that this repository picks their versions.

A test installs the packed package in an empty project and fails if anything else is installed with it, or if the built code imports anything but Node.js.

## Alternatives considered

- **Install Next.js and React too:** it would take the installed packages from 211 MB to 554 MB, for an example that needs nothing from them.
- **Write small stand-ins for the types of the frameworks:** nothing to install, but the examples would be checked against our guess of each framework, not the framework.
- **Do not check the examples:** the cheapest, but a broken example is the first thing a new user would meet.
- **A package of its own for the examples, in a workspace:** it keeps the list apart, but adds a second manifest and setup for seven packages that never reach a user.

## Consequences

A change in a framework that breaks an example is seen when its version is updated here. Installing the repository takes about 22 MB more, and there are more packages to keep up to date. Nothing of Next.js itself is tested, only that the handler is a correct function of `Request` and `Response`.

## Revisit when

An example needs something that only the package `next` has, or a framework here drops a version of Node.js that this package supports.
